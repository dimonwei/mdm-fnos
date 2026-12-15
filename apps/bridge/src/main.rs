//! Mister 下载管理器 —— 飞牛 NAS 中间层。
//!
//! 职责：把 `<应用目录>/web` 发给飞牛网关（监听 `app.sock`），并把页面的 `/api/cmd`
//! 转成引擎本机通道的一行 JSON，应答原样回传。
//!
//! 用法：`mdm-fnos-bridge`（按环境变量）、`--tcp <端口>`（本机调试）、`--seed`（写默认设置后退出）。
//! 环境变量：`MDM_DATA_DIR`（必需）、`TRIM_APPDEST`、`MDM_GATEWAY_PREFIX`（默认 `/app/cn-dimonvic-mdm`）。

use std::convert::Infallible;
use std::io::Write as _;
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt as _, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::net::{TcpListener, UnixListener};

/// 引擎应答等多久：它自己给命令留 2 秒，这里多给一点。
const REPLY_WAIT: Duration = Duration::from_secs(6);
/// 连本机通道的上限，短一点：连不上就是没在跑，立刻报失联比干等好。
const CONNECT_WAIT: Duration = Duration::from_millis(600);

/// 请求体上限 64 KB：正常请求只有几 KB。`panic = "abort"` 下，超大 body 会直接打停整个应用。
const BODY_LIMIT: usize = 64 * 1024;

// ---------------------------------------------------------------- 错误码
// 回给页面的 `code` 全集中在这里，前端按 code 分流文案。

mod code {
    /// 读不到引擎的设置文件。
    pub const SETTINGS_UNREADABLE: &str = "settings-unreadable";
    /// 选的保存位置不能用。
    pub const BAD_DOWNLOADS_DIR: &str = "bad-downloads-dir";
    /// 设置写不进磁盘。
    pub const SETTINGS_WRITE: &str = "settings-write";
    /// 改完设置重启引擎失败。
    pub const RESTART_FAILED: &str = "restart-failed";
    /// 初始化流程失败。
    pub const SETUP_FAILED: &str = "setup-failed";
    /// 文件系统的一般性失败（读不到、不是目录…）。
    pub const FS: &str = "fs";
    /// 这个位置不是给下载用的。
    pub const FS_NOT_ALLOWED: &str = "fs-not-allowed";
    /// 目录在允许范围内，但这个应用用户写不进去（多半是没授权）。
    pub const DIR_NOT_WRITABLE: &str = "dir-not-writable";
    /// 新建文件夹失败。
    pub const MKDIR: &str = "mkdir";
    /// 引擎说这条命令没做成（话是引擎给的）。
    pub const ENGINE_ERROR: &str = "engine-error";
    /// 引擎没在跑。
    pub const ENGINE_DOWN: &str = "engine-down";
    /// 请求本身不合法：不是 JSON、缺字段、读不到请求体。
    pub const BAD_REQUEST: &str = "bad-request";
    /// 请求体超过上限。
    pub const TOO_LARGE: &str = "too-large";
    /// 命令不在白名单里。
    pub const BAD_CMD: &str = "bad-cmd";
    /// 跨站请求被拦。
    pub const FORBIDDEN_ORIGIN: &str = "forbidden-origin";
    /// 路径不存在。
    pub const NOT_FOUND: &str = "not-found";
    /// 方法不对。
    pub const METHOD: &str = "method";
    /// 身份明确是普通用户，动了只有管理员能动的动作。
    pub const FORBIDDEN_USER: &str = "forbidden-user";
    /// 远程端口还没登录；页面据此显示密码框。
    pub const AUTH_REQUIRED: &str = "auth-required";
    /// 密码不对。
    pub const BAD_PASSWORD: &str = "bad-password";
    /// 试错次数太多，暂时锁住。
    pub const TOO_MANY_TRIES: &str = "too-many-tries";
    /// 开了远程访问却没设密码。
    pub const NO_PASSWORD: &str = "no-password";
}

/// 取锁不 panic：中毒了也照旧用里面的值（`panic = "abort"` 下一次 panic 就是进程退出）。
fn lock<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let seeding = args.iter().any(|a| a == "--seed");
    // 给启动脚本用：把用户选过的下载目录打到 stdout（没有就什么都不打）。
    // 应用升级或 NAS 重启后由脚本重新拉起引擎，得回到用户选的位置，
    // 不能退回共享目录/应用目录——接口显示的却还是用户选的那个，成两张皮。
    let printing = args.iter().any(|a| a == "--print-downloads");
    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("不能创建运行时：{e}");
            return ExitCode::FAILURE;
        }
    };

    let cfg = match Config::load(&args, !(seeding || printing)) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };

    if printing {
        if let Some(dir) = read_ui_cfg(&cfg.data_dir).downloads_dir {
            println!("{dir}");
        }
        return ExitCode::SUCCESS;
    }

    // 只改设置：放在引擎启动之前跑，避免和引擎抢着写列表文件。
    if seeding {
        return match cfg.seed() {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("设置没能写入：{e}");
                ExitCode::FAILURE
            }
        };
    }

    let tcp = arg_value(&args, "--tcp").or_else(|| std::env::var("MDM_BRIDGE_TCP").ok());

    // 日志轮转要用的目录。装了才有（调试时没有 TRIM_PKGVAR），取不到就不转。
    let log_dir = std::env::var("TRIM_PKGVAR").map(PathBuf::from).ok();

    let result = rt.block_on(async move {
        // 启动脚本只在"起进程"那一刻转一次日志。NAS 上应用可能几十天不重启，
        // 所以这里再挂一个常驻的看门任务，跟服务一起跑、一起退。
        if let Some(dir) = log_dir {
            tokio::spawn(rotate_logs_forever(dir));
        }
        match tcp.and_then(|v| v.trim().parse::<u16>().ok()) {
            Some(port) => serve_tcp(cfg, port).await,
            None => serve_socket(cfg).await,
        }
    });

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("中间层退出：{e}");
            ExitCode::FAILURE
        }
    }
}

/// 取 `--name value` 或 `--name=value` 的值。
fn arg_value(args: &[String], name: &str) -> Option<String> {
    for (i, a) in args.iter().enumerate() {
        if a == name {
            return args.get(i + 1).cloned();
        }
        if let Some(v) = a.strip_prefix(&format!("{name}=")) {
            return Some(v.to_string());
        }
    }
    None
}

struct Config {
    data_dir: PathBuf,
    web_dir: PathBuf,
    /// 页面目录规范后的真实路径。静态文件逐个拿它做前缀比对，符号链接也逃不出去。
    /// 启动时算一次：每个请求都 canonicalize 目录纯属浪费。
    web_root: PathBuf,
    socket: PathBuf,
    prefix: String,
}

impl Config {
    /// `need_serve`：要监听才需要页面目录与套接字路径；`--seed` 只要数据目录。
    fn load(args: &[String], need_serve: bool) -> Result<Config, String> {
        let data_dir = arg_value(args, "--data")
            .or_else(|| std::env::var("MDM_DATA_DIR").ok())
            .map(PathBuf::from)
            .ok_or("没有数据目录：请给 MDM_DATA_DIR 或 --data <目录>。")?;

        let appdest = std::env::var("TRIM_APPDEST").map(PathBuf::from).ok();
        let web_dir = arg_value(args, "--web")
            .map(PathBuf::from)
            .or_else(|| appdest.as_ref().map(|d| d.join("web")))
            .unwrap_or_default();

        let socket = arg_value(args, "--socket")
            .map(PathBuf::from)
            .or_else(|| appdest.as_ref().map(|d| d.join("app.sock")))
            .unwrap_or_default();

        if need_serve && web_dir.as_os_str().is_empty() {
            return Err("没有页面目录：请给 TRIM_APPDEST 或 --web <目录>。".into());
        }
        if need_serve && socket.as_os_str().is_empty() {
            return Err("没有套接字路径：请给 TRIM_APPDEST 或 --socket <路径>。".into());
        }

        let prefix = arg_value(args, "--prefix")
            .or_else(|| std::env::var("MDM_GATEWAY_PREFIX").ok())
            .unwrap_or_else(|| "/app/cn-dimonvic-mdm".to_string());

        Ok(Config {
            data_dir,
            // 目录不存在时（`--seed`、或页面还没装好）保持原样，静态服务会如实 404。
            web_root: web_dir.canonicalize().unwrap_or_else(|_| web_dir.clone()),
            web_dir,
            socket,
            prefix: prefix.trim_end_matches('/').to_string(),
        })
    }

    /// 首次启动前补默认值（32 线程、不限速）。文件不存在就建最小完整文件；
    /// 文件已存在就**只补缺失的键**，绝不覆盖用户改过的值。
    /// 启动脚本每次 start 都会调它——以前这里无条件写死三项，等于每次重启
    /// 都把用户在设置页改的连接数与限速开关重置回默认。
    fn seed(&self) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.data_dir)?;
        let file = self.data_dir.join("downloads.json");

        let (mut root, fresh): (Value, bool) = match std::fs::read(&file) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(v) => (v, false),
                // 读不懂就别碰：宁可保持引擎默认，也不能把用户的列表弄坏。
                Err(_) => {
                    eprintln!("{} 读不懂，保持原样。", file.display());
                    return Ok(());
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (
                json!({
                    "next_id": 1,
                    "items": [],
                    "settings": {},
                    "queues": [],
                    "version": 2
                }),
                true,
            ),
            Err(e) => return Err(e),
        };

        if !root.get("settings").is_some_and(Value::is_object) {
            root["settings"] = json!({});
        }
        let obj = root["settings"]
            .as_object_mut()
            .ok_or_else(|| std::io::Error::other("settings 不是对象"))?;
        let mut filled = false;
        for (key, val) in [
            ("max_connections", json!(32)),
            ("speed_limit_on", json!(false)),
            // 32 在允许的上限之内，不需要解锁开关。
            ("many_connections", json!(false)),
        ] {
            if !obj.contains_key(key) {
                obj.insert(key.to_string(), val);
                filled = true;
            }
        }
        // 文件本来就存在且三个键都在：一个字都不写，少一次磁盘写也不会动到引擎正在用的文件。
        if !fresh && !filled {
            return Ok(());
        }
        write_atomic(&file, &serde_json::to_vec(&root)?)
    }
}

/// 先写临时文件再改名：中途断电也不会留下半个文件。
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    std::fs::rename(&tmp, path)
}

// ---------------------------------------------------------------- 本机通道

/// 引擎本机通道的一次失败。
enum Failed {
    /// 引擎没在跑（没有 ipc.json，或端口连不上）。
    Down(String),
    /// 引擎收到了但答得不对。
    Refused(String),
}

/// 缓存住的引擎端点：(端口, 令牌, 文件 mtime, 文件长度, 什么时候读的)。
///
/// 文件只有几十字节，但页面每秒都在问——每秒一次完整的 openat + 解析纯属白给。
/// 用 mtime 加长度做轻校验（一次 stat，比读盘便宜一个数量级），变了才重读。
static ENDPOINT: std::sync::Mutex<Option<(u16, String, u64, u64, std::time::Instant)>> =
    std::sync::Mutex::new(None);

/// 缓存的有效期上限。
///
/// 光看 mtime 有个边角情况：文件系统时间精度只到秒，引擎若在一秒内重启两次、
/// 恰好长度也一样，就会命中旧缓存。加这个上限兜底，最坏几秒内自己恢复。
const ENDPOINT_TTL: Duration = Duration::from_secs(3);

/// 读一次 `ipc.json` 里的端口与令牌。
///
/// 带缓存：引擎重启后这两个值都会变，靠 mtime 与长度判断有没有变。
fn endpoint(data_dir: &Path) -> Result<(u16, String), Failed> {
    let path = data_dir.join("ipc.json");
    let stamp = std::fs::metadata(&path).ok().map(|m| {
        let t = m
            .modified()
            .ok()
            .and_then(|v| v.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        (t, m.len())
    });

    if let Some((t, l)) = stamp {
        if let Some((port, token, ct, cl, at)) = lock(&ENDPOINT).as_ref() {
            if *ct == t && *cl == l && at.elapsed() < ENDPOINT_TTL {
                return Ok((*port, token.clone()));
            }
        }
    }

    let (port, token) = read_endpoint_file(&path)?;
    if let Some((t, l)) = stamp {
        *lock(&ENDPOINT) = Some((port, token.clone(), t, l, std::time::Instant::now()));
    }
    Ok((port, token))
}

/// 真正去读 `ipc.json`。缓存没命中时才走这里。
fn read_endpoint_file(path: &Path) -> Result<(u16, String), Failed> {
    let bytes = std::fs::read(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            Failed::Down("引擎还没启动".into())
        } else {
            Failed::Down(format!("读不到 {}：{e}", path.display()))
        }
    })?;
    let v: Value = serde_json::from_slice(&bytes)
        .map_err(|e| Failed::Down(format!("{} 格式不对：{e}", path.display())))?;
    let port = v
        .get("port")
        .and_then(Value::as_u64)
        .ok_or_else(|| Failed::Down("ipc.json 里没有端口".into()))? as u16;
    let token = v
        .get("token")
        .and_then(Value::as_str)
        .ok_or_else(|| Failed::Down("ipc.json 里没有令牌".into()))?
        .to_string();
    Ok((port, token))
}

/// 把一条命令发给引擎，拿回应答的原始字节（首尾空白已去掉）。
///
/// 和 `ask_raw` 只差一点：不解析。列表应答动辄几百 KB，而桥对它的加工在绝大多数
/// 请求里什么都不做——实测把「解析成树 + 重新序列化」这两步去掉，整条链路的
/// 中位耗时从 8.9 毫秒降到 2 毫秒出头。
async fn ask_raw_bytes(data_dir: &Path, cmd: &Value) -> Result<Vec<u8>, Failed> {
    let (port, token) = endpoint(data_dir)?;

    let mut envelope = match cmd {
        Value::Object(map) => map.clone(),
        _ => return Err(Failed::Refused("命令必须是对象".into())),
    };
    envelope.insert("token".into(), Value::String(token));
    let mut line = serde_json::to_string(&Value::Object(envelope))
        .map_err(|e| Failed::Refused(e.to_string()))?;
    line.push('\n');

    let addr = std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, port));
    let stream = tokio::time::timeout(CONNECT_WAIT, tokio::net::TcpStream::connect(addr))
        .await
        .map_err(|_| Failed::Down("连引擎超时".into()))?
        .map_err(|e| Failed::Down(format!("连不上引擎：{e}")))?;

    let (rd, mut wr) = stream.into_split();
    wr.write_all(line.as_bytes())
        .await
        .map_err(|e| Failed::Down(format!("写不进引擎：{e}")))?;

    let mut reader = BufReader::new(rd);
    let mut raw: Vec<u8> = Vec::new();
    tokio::time::timeout(REPLY_WAIT, reader.read_until(b'\n', &mut raw))
        .await
        .map_err(|_| Failed::Refused("引擎没有应答".into()))?
        .map_err(|e| Failed::Refused(format!("读不到应答：{e}")))?;

    // 行尾的 \n、\r 要剪掉，否则拼进外层 JSON 时会把格式弄坏。
    // 首尾空白一并去掉，和原来 trim 的行为对齐。
    while raw.last().is_some_and(|c| c.is_ascii_whitespace()) {
        raw.pop();
    }
    let lead = raw
        .iter()
        .position(|c| !c.is_ascii_whitespace())
        .unwrap_or(raw.len());
    if lead > 0 {
        raw.drain(..lead);
    }
    if raw.is_empty() {
        return Err(Failed::Refused("引擎没有应答".into()));
    }
    Ok(raw)
}

/// 列表命令的直通取值。引擎 0.6.0 起「自动化接口」默认关闭（上游要 `api on`
/// 才开），而列表为了省一次解析走的是直路、绕过了 `ask()` 里的自动开启——
/// 所以这里补一次：看到 `api-off` 就先开接口再重问，结果保持原始字节。
async fn ask_list_bytes(data_dir: &Path, cmd: &Value) -> Result<Vec<u8>, Failed> {
    let raw = ask_raw_bytes(data_dir, cmd).await?;
    // 只在应答里出现 `api-off`（那是一条几十字节的报错）时才多问一次，
    // 正常列表不做任何解析，直路还是直路。
    if !raw.windows(7).any(|w| w == b"api-off") {
        return Ok(raw);
    }
    let _ = ask_raw_bytes(data_dir, &json!({ "api": true })).await;
    ask_raw_bytes(data_dir, cmd).await
}

/// 把一条命令发给引擎，拿回解析后的应答。线上格式是扁平的：
/// `{"token":"…","url":"…","action":"pause","ids":[1]}`，命令字段与 token 同级。
async fn ask_raw(data_dir: &Path, cmd: &Value) -> Result<Value, Failed> {
    let raw = ask_raw_bytes(data_dir, cmd).await?;
    let Ok(text) = std::str::from_utf8(&raw) else {
        return Err(Failed::Refused("引擎应答不是文本".into()));
    };
    match serde_json::from_str(text) {
        Ok(v) => Ok(v),
        // 普通"加任务"这类命令，引擎只回一行 `ok`（不是 JSON）。
        // 照实当成成功，别因为"不是 JSON"就把已经加上的任务报成失败。
        Err(_) => match text {
            "ok" => Ok(json!({ "acked": "ok" })),
            "busy" => Err(Failed::Refused("引擎正忙，请稍后再试".into())),
            "timeout" => Err(Failed::Refused("引擎没来得及处理".into())),
            other => Ok(json!({ "acked": other })),
        },
    }
}

/// 上一份列表应答的字节，以及它的版本号。
///
/// 存字节而不是树：比对 531 KB 只要十六微秒，比重新解析快四百倍。
/// 版本号单调递增——页面凭它判断「我手上这份是不是最新的」，所以多开几个标签页、
/// 或者中途有人刷新，都不会出现「早就变过了却永远看不到」的情况。
static LAST_LIST: std::sync::Mutex<(u64, Vec<u8>)> = std::sync::Mutex::new((0, Vec::new()));

/// 小于这个体积不值得压：压完反而更大，还要多付一次压缩的 CPU。
///
/// 16 KB 是量出来的：五十条任务约 15 KB，压一次要 0.2 毫秒，而在千兆局域网上
/// 省下的传输也就 0.12 毫秒——基本打平，不如不压。再往上就明显划算：
/// 一千七百多条时 538 KB 压到 22 KB，省掉二十多倍的流量。
const GZIP_MIN: usize = 16 * 1024;

/// 列表能不能走字节直通：只有「待解析磁力」与「放弃清单」都空时才行。
///
/// 这两个表非空时必须把应答解析成树才能对账（哪些磁力已经建好、哪些该替用户删掉）。
/// 宁可慢一点，也不能把这两件事漏了。
fn list_passthrough_ok() -> bool {
    // 两个锁分开取，不在持有 PENDINGS 的时候去拿 CANCELLED，避免锁序问题。
    // 先把结果落到一个 bool 上，让 PENDINGS 的守卫在这条语句结束时立刻释放。
    let no_pending = lock(&PENDINGS).is_empty();
    if !no_pending {
        return false;
    }
    // 顺手把过期的放弃记录扔掉。
    //
    // 以前这个表只增不减：唯一的清理点是 drop_cancelled()，而它只在引擎「真把这条
    // 任务建出来」时才命中。可用户既然点了「不等了」，引擎大概率永远不会建出来——
    // 于是这条 info hash 永久留在内存里，list_passthrough_ok() 从此恒为 false，
    // 列表字节直通（1.6.8 的核心优化）在本次进程存活期内彻底失效，每次列表都要
    // 解析成树再重新序列化一遍。
    //
    // 引擎自己只等 180 秒（LOOKUP_GIVE_UP 留了 10 秒余量）。过了这个点，这条磁力
    // 要么已经建出来并被 drop_cancelled 摘走，要么永远不会出现了，记录没有意义。
    let now = now_secs();
    let mut c = lock(&CANCELLED);
    c.retain(|(_, at)| now.saturating_sub(*at) < LOOKUP_GIVE_UP);
    c.is_empty()
}

/// 客户端认不认 gzip。只看头里有没有这个词，够用。
fn accepts_gzip(req: &Request<Incoming>) -> bool {
    req.headers()
        .get(hyper::header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.to_ascii_lowercase().contains("gzip"))
}

/// 压。失败就返回 None，调用方当没压处理——宁可不压，也不能把应答弄丢。
fn gzip_compress(input: &[u8]) -> Option<Vec<u8>> {
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(6));
    enc.write_all(input).ok()?;
    enc.finish().ok()
}

/// 发一份 JSON 字节。够大、客户端又认 gzip 时压一下。
///
/// 压缩只做在这里，不做进 `json_response`：只有列表应答会大到值得压，
/// 别的应答都是几百字节，压了纯亏。
fn json_bytes(
    status: StatusCode,
    mut body: Vec<u8>,
    ver: Option<u64>,
    gzip_ok: bool,
) -> Response<Full<Bytes>> {
    let mut encoded = false;
    if gzip_ok && body.len() >= GZIP_MIN {
        if let Some(z) = gzip_compress(&body) {
            if z.len() < body.len() {
                body = z;
                encoded = true;
            }
        }
    }
    let mut b = Response::builder()
        .status(status)
        .header("content-type", "application/json; charset=utf-8")
        .header("cache-control", "no-store");
    if encoded {
        b = b
            .header("content-encoding", "gzip")
            .header("vary", "accept-encoding");
    }
    if let Some(v) = ver {
        b = b.header("x-mdm-list-version", v.to_string());
    }
    b.body(Full::new(Bytes::from(body)))
        .unwrap_or_else(|_| Response::new(Full::new(Bytes::new())))
}

/// 列表的应答：能省则省。
///
/// 三件事按顺序判断——这一份跟上一份比变没变（整包比对）、这个客户端是不是
/// 已经拿到过这一版（凭版本号）、要不要压。三步都不需要把报文解析成树。
fn list_response(raw: Vec<u8>, client_ver: u64, gzip_ok: bool) -> Response<Full<Bytes>> {
    let ver = {
        let mut cur = lock(&LAST_LIST);
        if cur.1.as_slice() != raw.as_slice() {
            cur.0 = cur.0.wrapping_add(1);
            // 复用已有容量：五百多 KB 的缓冲不必每次重新分配。
            cur.1.clear();
            cur.1.extend_from_slice(&raw);
        }
        cur.0
    };

    // 客户端手上就是这一版：一个字节的内容都不用传。
    if client_ver != 0 && client_ver == ver {
        let body = format!("{{\"ok\":true,\"unchanged\":true,\"version\":{ver}}}");
        return json_bytes(StatusCode::OK, body.into_bytes(), Some(ver), false);
    }

    // 全量：把引擎的原始字节原样嵌进外壳里，全程不经过树。
    let mut body = Vec::with_capacity(raw.len() + 48);
    body.extend_from_slice(b"{\"ok\":true,\"version\":");
    body.extend_from_slice(ver.to_string().as_bytes());
    body.extend_from_slice(b",\"answer\":");
    body.extend_from_slice(&raw);
    body.push(b'}');
    json_bytes(StatusCode::OK, body, Some(ver), gzip_ok)
}

/// 引擎到底在不在：按 ipc.json 的端口真连一次（只连不发言）。
async fn engine_alive(data_dir: &Path) -> bool {
    let Ok((port, _)) = endpoint(data_dir) else {
        return false;
    };
    let addr = std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, port));
    tokio::time::timeout(CONNECT_WAIT, tokio::net::TcpStream::connect(addr))
        .await
        .is_ok_and(|r| r.is_ok())
}

/// 发一条命令；引擎回"接口没开"就先开再重试一次。开关会记进引擎设置，下次不必再开。
async fn ask(data_dir: &Path, cmd: &Value) -> Result<Value, Failed> {
    let answer = ask_raw(data_dir, cmd).await?;
    if answer.get("code").and_then(Value::as_str) == Some("api-off") {
        let _ = ask_raw(data_dir, &json!({ "api": true })).await;
        return ask_raw(data_dir, cmd).await;
    }
    Ok(answer)
}

// ---------------------------------------------------------------- 设置

/// 页面上允许改的项。只认这些，别的一概不碰：
/// 其余字段（窗口位置、主题、语言、账户…）是桌面端的东西，动了只会出问题。
const EDITABLE: &[&str] = &[
    // 保存位置（下载目录本身由桥单独管，见 `UiCfg`）
    "one_folder",
    "duplicate_action",
    "user_agent",
    // 连接
    "max_connections",
    "many_connections",
    // 限速：单文件 + 合计
    "speed_limit_on",
    "speed_limit_kb",
    "limiter_on_startup",
    "global_limit_on",
    "global_limit_kb",
    "global_only_active",
    // 代理
    "proxy_mode",
    "proxy_kind",
    "proxy_host",
    "proxy_port",
    "proxy_user",
    "proxy_pass",
    "proxy_http",
    "proxy_https",
    "proxy_ftp",
    "proxy_remote_dns",
    // 种子：公共 tracker 列表（引擎 #1776 那套）。
    // 只给「已经有 .torrent 字节」的种子补 announce，磁力解析不走这条路。
    "torrent_public_trackers",
    "torrent_public_trackers_url",
    // 远程管理（引擎自带的远程控制 + aria2 兼容接口）
    "remote_on",
    "remote_port",
    "remote_listen",
    "aria2_on",
    "aria2_port",
    "aria2_network",
];

/// 会被封存、不该出现在页面上的项：只回"有没有值"，不回值本身。
const SECRETS: &[&str] = &["proxy_pass"];

fn download_json_path(data_dir: &Path) -> PathBuf {
    data_dir.join("downloads.json")
}

fn download_json(cfg: &Config) -> PathBuf {
    download_json_path(&cfg.data_dir)
}

/// 把启动参数里的下载目录换成新的：有 `--downloads <目录>` 就改那个值，没有就补一对。
fn with_downloads(mut argv: Vec<String>, dir: &str) -> Vec<String> {
    let mut i = 0;
    while i < argv.len() {
        if argv[i] == "--downloads" {
            if i + 1 < argv.len() {
                argv[i + 1] = dir.to_string();
                return argv;
            }
        }
        if let Some(rest) = argv[i].strip_prefix("--downloads=") {
            let _ = rest;
            argv[i] = format!("--downloads={dir}");
            return argv;
        }
        i += 1;
    }
    argv.push("--downloads".into());
    argv.push(dir.to_string());
    argv
}

// ---------------------------------------------------------------- 桥自己的设置
// 下载目录是引擎的启动参数（`--downloads`），不是设置字段，所以由桥自己记，重启时替换。

/// 桥自己的设置：下载目录、初始化是否做过、远程访问开关。
/// 远程这几项不能混进 downloads.json——引擎重启会按自己的状态改写同名设置（踩过：一改端口远程就被关）。
struct UiCfg {
    downloads_dir: Option<String>,
    setup_done: bool,
    remote_on: bool,
    remote_port: u16,
    remote_listen: String,
    /// 远程端口的访问密码，存 `迭代次数$盐(hex):PBKDF2(hex)`，从不存明文。
    /// 没设就开不了远程监听——见 `remote_apply`。
    remote_pass: Option<String>,
}

fn ui_cfg_path(data_dir: &Path) -> PathBuf {
    data_dir.join("fnos-ui.json")
}

fn read_ui_cfg(data_dir: &Path) -> UiCfg {
    let path = ui_cfg_path(data_dir);
    let root: Value = std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_else(|| json!({}));
    UiCfg {
        downloads_dir: root
            .get("downloads_dir")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .filter(|s| !s.trim().is_empty()),
        setup_done: root.get("setup_done").and_then(Value::as_bool).unwrap_or(false),
        remote_on: root.get("remote_on").and_then(Value::as_bool).unwrap_or(false),
        remote_port: root
            .get("remote_port")
            .and_then(Value::as_u64)
            .map(|p| p.clamp(1, 65535) as u16)
            .unwrap_or(8463),
        remote_listen: root
            .get("remote_listen")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        remote_pass: root
            .get("remote_pass")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    }
}

fn write_ui_cfg(data_dir: &Path, cfg: &UiCfg) -> std::io::Result<()> {
    let path = ui_cfg_path(data_dir);
    let body = json!({
        "downloads_dir": cfg.downloads_dir.clone().unwrap_or_default(),
        "setup_done": cfg.setup_done,
        "remote_on": cfg.remote_on,
        "remote_port": cfg.remote_port,
        "remote_listen": cfg.remote_listen,
        // 哈希串，落盘也不怕被人看见；空串表示还没设密码。
        "remote_pass": cfg.remote_pass.clone().unwrap_or_default(),
    });
    write_atomic(&path, &serde_json::to_vec_pretty(&body)?)
}

/// 现在生效的下载目录：桥里选的那个（目录还在）优先，其次启动脚本给的。
/// 和启动脚本 `downloads_dir()` 的判定保持一致：选过的目录不在了就退回默认，
/// 不能界面显示一个位置、引擎实际下到另一个位置。
fn downloads_now(cfg: &Config) -> String {
    read_ui_cfg(&cfg.data_dir)
        .downloads_dir
        .filter(|d| Path::new(d).is_dir())
        .or_else(|| {
            std::env::var("MDM_DOWNLOADS")
                .ok()
                .filter(|d| !d.trim().is_empty())
        })
        .unwrap_or_default()
}

/// 读当前设置：只给出允许编辑的项，其余不外泄。
fn read_settings(cfg: &Config) -> Result<Value, String> {
    let path = download_json(cfg);
    let bytes = std::fs::read(&path).map_err(|e| format!("读不到 {}：{e}", path.display()))?;
    let root: Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("{} 格式不对：{e}", path.display()))?;
    let mut out = serde_json::Map::new();
    let mut has_pass = false;
    if let Some(settings) = root.get("settings").and_then(Value::as_object) {
        for key in EDITABLE {
            let Some(v) = settings.get(*key) else { continue };
            if SECRETS.contains(key) {
                has_pass = v.as_str().is_some_and(|s| !s.is_empty());
                continue;
            }
            // 没写过的项按引擎默认不回，页面自己给默认值。
            out.insert((*key).to_string(), v.clone());
        }
    }
    out.insert("proxy_pass_set".into(), json!(has_pass));
    // aria2 的令牌要给 AriaNg 这类客户端填，所以照实给；它只对本机的这个应用有意义。
    let token = root
        .get("settings")
        .and_then(|s| s.get("aria2_token"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let token_set = !token.trim().is_empty();
    out.insert("aria2_token_set".into(), json!(token_set));
    if token_set {
        out.insert("aria2_token".into(), json!(token));
    }
    // 远程这几项归桥自己管（引擎那套要先配对，这里不用），以 fnos-ui.json 为准。
    let ui = read_ui_cfg(&cfg.data_dir);
    out.insert("remote_on".into(), json!(ui.remote_on));
    out.insert("remote_port".into(), json!(ui.remote_port));
    out.insert("remote_listen".into(), json!(ui.remote_listen));
    // 只告诉页面"设没设"，密码本身（哪怕是哈希）一个字都不出去。
    out.insert("remote_pass_set".into(), json!(ui.remote_pass.is_some()));
    Ok(Value::Object(out))
}

/// 校验一项设置。宁可拒绝，也不写进一个引擎读不懂的值。
fn clean_setting(key: &str, value: &Value) -> Result<Value, String> {
    let bad = |what: &str| format!("{key} {what}");
    match key {
        "max_connections" => {
            let n = value.as_u64().ok_or_else(|| bad("要是整数"))?;
            // 1 起步；上限 128 是给"解锁"留的余量。
            Ok(json!(n.clamp(1, 128) as u32))
        }
        "speed_limit_kb" | "global_limit_kb" => {
            let n = value.as_u64().ok_or_else(|| bad("要是整数（KB/秒）"))?;
            Ok(json!(n.clamp(1, 4_194_304)))
        }
        "remote_port" | "aria2_port" => {
            let n = value.as_u64().ok_or_else(|| bad("要是端口号"))?;
            if n < 1 || n > 65535 {
                return Err(bad("要在 1–65535 之间"));
            }
            Ok(json!(n as u16))
        }
        // 0 不代理 / 1 跟随系统 / 2 自动脚本 / 3 手动
        "proxy_mode" => {
            let n = value.as_u64().ok_or_else(|| bad("要是 0–3"))?;
            Ok(json!(n.min(3) as u8))
        }
        // 0 询问 / 1 自动改名 / 2 直接覆盖 / 3 完成的就弹窗，否则接着下
        "duplicate_action" => {
            let n = value.as_u64().ok_or_else(|| bad("要是 0–3"))?;
            Ok(json!(n.min(3) as u8))
        }
        "proxy_kind" => {
            let s = value.as_str().ok_or_else(|| bad("要是 http/https/socks5/socks4"))?;
            match s {
                "http" | "https" | "socks5" | "socks4" => Ok(json!(s)),
                other => Err(bad(&format!("不认识代理类型 {other}"))),
            }
        }
        "proxy_host" => {
            let s = value.as_str().ok_or_else(|| bad("要是文字"))?;
            let s = s.trim();
            if s.len() > 255 {
                return Err(bad("太长了"));
            }
            // 端口单独有字段，这里别混进 `host:port`。
            if s.contains(char::is_whitespace) {
                return Err(bad("里不能有空格"));
            }
            Ok(json!(s))
        }
        "proxy_port" => {
            let s = value.as_str().ok_or_else(|| bad("要是文字（端口号）"))?;
            let s = s.trim();
            if s.is_empty() {
                return Ok(json!(""));
            }
            let n: u32 = s.parse().map_err(|_| bad("要是数字"))?;
            if n < 1 || n > 65535 {
                return Err(bad("要在 1–65535 之间"));
            }
            Ok(json!(s))
        }
        "proxy_user" | "proxy_pass" => {
            let s = value.as_str().ok_or_else(|| bad("要是文字"))?;
            if s.len() > 512 {
                return Err(bad("太长了"));
            }
            Ok(json!(s))
        }
        "user_agent" => {
            let s = value.as_str().ok_or_else(|| bad("要是文字"))?;
            let s = s.trim();
            if s.len() > 400 {
                return Err(bad("太长（最多 400 字）"));
            }
            Ok(json!(s))
        }
        // 监听地址：空 = 所有局域网地址；也可以是某个 IP。
        "remote_listen" => {
            let s = value.as_str().ok_or_else(|| bad("要是文字"))?;
            let s = s.trim();
            if s.is_empty() || s.parse::<std::net::IpAddr>().is_ok() {
                Ok(json!(s))
            } else {
                Err(bad("要是一个 IP 地址，或者留空"))
            }
        }
        // tracker 列表地址。空串是合法值，意思是"用内置的默认地址"——
        // 页面上的"恢复默认"就是把这一项清空，而不是把默认地址抄一份存进来，
        // 那样内置默认将来换了，老用户的设置会把新默认压住。
        "torrent_public_trackers_url" => {
            let s = value.as_str().ok_or_else(|| bad("要是文字（列表地址）"))?;
            let s = s.trim();
            if s.is_empty() {
                return Ok(json!(""));
            }
            if s.chars().count() > 400 {
                return Err(bad("太长（最多 400 字）"));
            }
            let lower = s.to_ascii_lowercase();
            // 引擎那边只认 http/https（`public_trackers::download` 自己再判一次），
            // 这里先挡一道，省得存进去一个到用的时候才报错的地址。
            if !(lower.starts_with("http://") || lower.starts_with("https://")) {
                return Err(bad("要以 http:// 或 https:// 开头"));
            }
            if s.contains(char::is_whitespace) {
                return Err(bad("里不能有空格或换行"));
            }
            Ok(json!(s))
        }
        "one_folder"
        | "many_connections"
        | "speed_limit_on"
        | "limiter_on_startup"
        | "global_limit_on"
        | "global_only_active"
        | "proxy_http"
        | "proxy_https"
        | "proxy_ftp"
        | "proxy_remote_dns"
        | "torrent_public_trackers"
        | "remote_on"
        | "aria2_on"
        | "aria2_network" => Ok(json!(value.as_bool().ok_or_else(|| bad("要是 true/false"))?)),
        other => Err(format!("{other} 不允许改")),
    }
}

/// 把改动合并进 `settings`，别的字段原样保留，然后原子写回。
/// 引擎重启后会读这份文件，所以改动一定在它退出之后写（调用方负责顺序）。
fn patch_settings(cfg: &Config, patch: &serde_json::Map<String, Value>) -> Result<Value, String> {
    let path = download_json(cfg);
    let bytes = std::fs::read(&path).map_err(|e| format!("读不到 {}：{e}", path.display()))?;
    let mut root: Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("{} 格式不对：{e}", path.display()))?;
    if !root.get("settings").is_some_and(Value::is_object) {
        root["settings"] = json!({});
    }

    let mut applied = serde_json::Map::new();
    for (key, value) in patch {
        if !EDITABLE.contains(&key.as_str()) {
            continue;
        }
        let clean = clean_setting(key, value)?;
        root["settings"][key] = clean.clone();
        applied.insert(key.clone(), clean);
    }

    let text = serde_json::to_vec_pretty(&root).map_err(|e| format!("序列化失败：{e}"))?;
    write_atomic(&path, &text).map_err(|e| format!("写不进 {}：{e}", path.display()))?;
    Ok(Value::Object(applied))
}

// ---------------------------------------------------------------- 公共 tracker 列表

/// 引擎内置的默认列表地址。与引擎里那个常量是同一份东西
/// （`mdm_torrent::public_trackers::DEFAULT_LIST`），桥不依赖引擎的 crate，
/// 所以这里抄一份；改的时候两边一起改。
///
/// 换成 jsDelivr 而不是 GitHub 的 raw：同一个仓库、同一份内容，
/// jsDelivr 在国内各运营商都能直连，GitHub 的 raw 经常解析到连不通的地址。
const DEFAULT_TRACKER_LIST: &str =
    "https://cdn.jsdelivr.net/gh/ngosang/trackerslist@master/trackers_best.txt";

/// 引擎上次取到的列表存在这儿（它自己写，这里只读）。
fn tracker_cache_path(data_dir: &Path) -> PathBuf {
    data_dir.join("torrents").join("public-trackers.json")
}

/// 缓存里有什么：取没取过、从哪儿取的、什么时候取的、几条。
fn read_tracker_cache(data_dir: &Path) -> Value {
    let Ok(raw) = std::fs::read(tracker_cache_path(data_dir)) else {
        return json!({ "has": false });
    };
    let Ok(doc) = serde_json::from_slice::<Value>(&raw) else {
        return json!({ "has": false });
    };
    let list: Vec<String> = doc
        .get("trackers")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let secs = |k: &str| doc.get(k).and_then(Value::as_u64).unwrap_or(0);
    json!({
        "has": true,
        "source": doc.get("source").and_then(Value::as_str).unwrap_or(""),
        "tried": secs("tried"),
        "fetched": secs("fetched"),
        "count": list.len(),
        "sample": list.iter().take(3).cloned().collect::<Vec<_>>(),
    })
}

/// 拿地址去真取一次。只用系统自带的 curl / wget：
/// 桥里为了这一个按钮引一套 HTTP + TLS 栈不值得，二进制会大出一截。
async fn probe_tracker_list(url: String) -> Result<(usize, Vec<String>), String> {
    let body = tokio::task::spawn_blocking(move || fetch_text(&url))
        .await
        .map_err(|e| format!("取列表的线程没能跑起来：{e}"))??;
    let list = parse_tracker_lines(&body);
    if list.is_empty() {
        return Err(
            "取回来了，但里面一条 tracker 都没有——多半不是列表，或者被拦截成了一个网页".into(),
        );
    }
    Ok((list.len(), list))
}

/// 列表上限：跟引擎一致（`public_trackers::MAX_LIST_BYTES`）。超了只留前面这些。
const MAX_LIST_BYTES: usize = 256 * 1024;

/// 取回来的正文。curl 优先，没有就换 wget；两个都没有就说清楚。
fn fetch_text(url: &str) -> Result<String, String> {
    // `--range` 让服务端只发前 256 KB；不认这个头的服务端会发全文，下面再截一次。
    let tries: [(&str, Vec<&str>); 2] = [
        (
            "curl",
            vec![
                "-sS",
                "-L",
                "--max-time",
                "12",
                "--range",
                "0-262143",
                url,
            ],
        ),
        ("wget", vec!["-q", "-O", "-", "--timeout=12", url]),
    ];
    let mut missing = 0;
    let mut last = String::new();
    for (prog, args) in tries {
        let out = std::process::Command::new(prog)
            .args(&args)
            .stdin(std::process::Stdio::null())
            .output();
        let out = match out {
            Ok(o) => o,
            // 这个程序不在这台机器上，换下一个。
            Err(_) => {
                missing += 1;
                continue;
            }
        };
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_owned();
            last = if err.is_empty() {
                format!("{prog} 取不回来（退出码 {:?}）", out.status.code())
            } else {
                // curl 的报错原文是英文，前面补一句中文说清楚是谁说的。
                format!("{prog} 取不回来：{err}")
            };
            continue;
        }
        let mut bytes = out.stdout;
        bytes.truncate(MAX_LIST_BYTES);
        return Ok(String::from_utf8_lossy(&bytes).into_owned());
    }
    if missing == 2 {
        return Err("这台机器上既没有 curl 也没有 wget，没法替你去取".into());
    }
    Err(last)
}

/// 按引擎的规则读列表：一行一条，空行和 `#` 注释跳过，本机/局域网的地址不要，
/// 同一条只留一次，最多 200 条（`public_trackers::parse`）。
fn parse_tracker_lines(body: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in body.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || line.len() > 512 {
            continue;
        }
        if !tracker_allowed(line) || out.iter().any(|t| t == line) {
            continue;
        }
        out.push(line.to_owned());
        if out.len() == 200 {
            break;
        }
    }
    out
}

/// 这条 tracker 引擎会不会用（`trackers::allowed` 的大致同一套判断）。
fn tracker_allowed(tracker: &str) -> bool {
    let lower = tracker.to_ascii_lowercase();
    if !(lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("udp://"))
    {
        return false;
    }
    let Some((_, rest)) = lower.split_once("://") else {
        return false;
    };
    // 主机部分：去掉可能的 `用户:口令@`，再去掉端口。
    let host = rest.split('/').next().unwrap_or("");
    let host = match host.rsplit_once('@') {
        Some((_, h)) => h,
        None => host,
    };
    let host = if let Some(v6) = host.strip_prefix('[') {
        v6.split(']').next().unwrap_or("")
    } else {
        host.split(':').next().unwrap_or("")
    };
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".local")
        || host.ends_with(".lan")
        || host.ends_with(".localhost")
    {
        return false;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(ip) => !private_ip(ip),
        // 域名：引擎那边还要再解析一次，这里只按字面放行。
        Err(_) => true,
    }
}

/// 本机、内网、保留段的地址。
fn private_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.octets()[0] == 0
        }
        std::net::IpAddr::V6(v6) => {
            let s = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || (s[0] & 0xfe00) == 0xfc00
                || (s[0] & 0xffc0) == 0xfe80
        }
    }
}

// ---------------------------------------------------------------- 目录浏览
// 页面在浏览器里选不了 NAS 路径，这里替它列目录、建目录（只列目录）。

/// 能不能写：先看权限位，位说不行的再真写一次确认。
/// 这个标记会禁用「选择」按钮，判错就把人挡在外面；ACL 显式授权的目录权限位是 0 却真能写，
/// 所以宁可少见地多写一次。
fn writable_probe(dir: &Path) -> bool {
    match std::fs::metadata(dir) {
        Ok(m) if m.is_dir() => m.permissions().mode() & 0o222 != 0 || write_probe_strict(dir),
        _ => false,
    }
}

/// 真写一次再删掉：只在定下保存位置时用一次，准比快重要。
fn write_probe_strict(dir: &Path) -> bool {
    let probe = dir.join(".mdm-write-check");
    match std::fs::OpenOptions::new().write(true).create(true).truncate(true).open(&probe) {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// 把系统错误翻成能看懂的话。
fn fs_why(path: &Path, e: &std::io::Error) -> String {
    use std::io::ErrorKind::*;
    match e.kind() {
        NotFound => format!("{} 不存在", path.display()),
        PermissionDenied => format!("没有权限访问 {}", path.display()),
        _ => format!("读不了 {}：{e}", path.display()),
    }
}

/// 列一个目录下的子目录。
fn list_dirs(path: &Path) -> Result<Value, String> {
    let rd = std::fs::read_dir(path).map_err(|e| fs_why(path, &e))?;
    let mut dirs: Vec<(String, String)> = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        // 隐藏目录（.recycle、.Trash…）不列：选了也是给自己找麻烦。
        if name.starts_with('.') {
            continue;
        }
        let p = entry.path();
        // 符号链接指到目录的也算目录（飞牛的共享目录常是链接）。
        let is_dir = match entry.file_type() {
            Ok(ft) if ft.is_symlink() => std::fs::metadata(&p).is_ok_and(|m| m.is_dir()),
            Ok(ft) => ft.is_dir(),
            Err(_) => false,
        };
        if !is_dir {
            continue;
        }
        dirs.push((name, p.display().to_string()));
    }
    dirs.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));

    let parent = path
        .parent()
        .filter(|p| *p != path)
        .map(|p| p.display().to_string());

    Ok(json!({
        "path": path.display().to_string(),
        "parent": parent,
        "writable": writable_probe(path),
        "dirs": dirs
            .into_iter()
            .map(|(name, path)| json!({ "name": name, "path": path }))
            .collect::<Vec<_>>(),
    }))
}

/// 把页面给的路径变成真实路径：必须绝对、必须存在、必须是目录。
fn resolve_dir(raw: &str) -> Result<PathBuf, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("没给路径".into());
    }
    let p = PathBuf::from(raw);
    if !p.is_absolute() {
        return Err(format!("要绝对路径，收到的是 {raw}"));
    }
    let real = p.canonicalize().map_err(|e| fs_why(&p, &e))?;
    if !real.is_dir() {
        return Err(format!("{} 不是目录", real.display()));
    }
    Ok(real)
}

/// 把一个"要往里下载"的目录逐层验一遍：真实存在、在允许的位置里、本应用用户写得进去。
///
/// 三步缺一不可，各自挡的是不同的事：
///   - `resolve_dir` 挡相对路径、不存在的路径、以及用符号链接指向别处；
///   - `in_place` 挡 `/etc`、`/volume-fake`、`/vol11` 冒充 `/vol1` 这类越界；
///   - `writable_probe` 挡"位置对但没授权"（飞牛共享目录走的是 ACL，
///     光看权限位会误判成不可写，所以它是先看位再真写一次）。
///
/// 返回的 `code` 直接回给页面，前端按它分流：越界是"换个位置"，
/// 不可写是"要不要去授权"，两种话不能混着说。
fn check_download_dir(cfg: &Config, raw: &str) -> Result<PathBuf, (String, &'static str)> {
    let real = resolve_dir(raw).map_err(|why| (why, code::FS))?;
    if !in_place(cfg, &real) {
        return Err((
            format!(
                "{} 不在可用的位置里：只能放到存储卷或应用共享目录下",
                real.display()
            ),
            code::FS_NOT_ALLOWED,
        ));
    }
    if !writable_probe(&real) {
        return Err((
            format!("{} 这个位置没有写入权限", real.display()),
            code::DIR_NOT_WRITABLE,
        ));
    }
    Ok(real)
}

/// 建一个目录（一层）。已存在就算成功。
fn make_dir(parent: &str, name: &str) -> Result<PathBuf, String> {
    let name = name.trim();
    if name.is_empty() || name.contains('/') || name == "." || name == ".." {
        return Err("名字不合法".into());
    }
    if name.starts_with('.') {
        return Err("不能以点开头".into());
    }
    let dir = resolve_dir(parent)?.join(name);
    std::fs::create_dir(&dir).or_else(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => Ok(()),
        _ => Err(fs_why(&dir, &e)),
    })?;
    Ok(dir)
}

/// 页面要用的下载目录：先确认在「能用的位置」里（与 `check_download_dir` 同一套
/// `in_place` 判定，别再出现「选的时候说行、存的时候越界」），没有就建起来，
/// 建好再真写一次，确认引擎下次能起得来。
fn prepare_downloads_dir(cfg: &Config, raw: &str) -> Result<PathBuf, (String, &'static str)> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(("没给目录".into(), code::BAD_DOWNLOADS_DIR));
    }
    let p = PathBuf::from(raw);
    if !p.is_absolute() {
        return Err((format!("要绝对路径，收到的是 {raw}"), code::BAD_DOWNLOADS_DIR));
    }
    // 越界的不给建：先按规范化后的目标路径判一次，再建，防「先建目录再判」留下垃圾。
    let probe = real_path(&p).ok_or((
        format!("{} 这个路径算不出来", p.display()),
        code::BAD_DOWNLOADS_DIR,
    ))?;
    if !in_place(cfg, &probe) {
        return Err((
            format!(
                "{} 不在可用的位置里：只能放到存储卷或应用共享目录下",
                probe.display()
            ),
            code::FS_NOT_ALLOWED,
        ));
    }
    if !p.exists() {
        std::fs::create_dir_all(&p).map_err(|e| (fs_why(&p, &e), code::BAD_DOWNLOADS_DIR))?;
    }
    let real = p
        .canonicalize()
        .map_err(|e| (fs_why(&p, &e), code::BAD_DOWNLOADS_DIR))?;
    if !in_place(cfg, &real) {
        return Err((
            format!(
                "{} 不在可用的位置里：只能放到存储卷或应用共享目录下",
                real.display()
            ),
            code::FS_NOT_ALLOWED,
        ));
    }
    if !real.is_dir() {
        return Err((format!("{} 不是目录", real.display()), code::BAD_DOWNLOADS_DIR));
    }
    if !write_probe_strict(&real) {
        return Err((
            format!("{} 不能写入（没有权限）", real.display()),
            code::DIR_NOT_WRITABLE,
        ));
    }
    Ok(real)
}

/// 取查询串里的一项（页面传的路径里有中文和斜杠，要解码）。
fn query_param(query: Option<&str>, name: &str) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == name {
            return Some(percent_decode(v));
        }
    }
    None
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok();
                match hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                    Some(v) => {
                        out.push(v);
                        i += 3;
                    }
                    None => {
                        out.push(b[i]);
                        i += 1;
                    }
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

/// `ipc.json` 里记的引擎进程号。
fn ipc_pid(data_dir: &Path) -> Option<u32> {
    let bytes = std::fs::read(data_dir.join("ipc.json")).ok()?;
    let v: Value = serde_json::from_slice(&bytes).ok()?;
    v.get("pid").and_then(Value::as_u64).map(|n| n as u32)
}

/// 进程还在不在。已经退出但还没被收尸的（僵尸）对 kill -0 仍算在，所以查内核状态。
fn proc_alive(pid: u32) -> bool {
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return false;
    };
    match stat.rsplit_once(") ") {
        Some((_, rest)) => !rest.starts_with('Z') && !rest.starts_with('X'),
        None => true,
    }
}

/// 从 `/proc/<pid>/<name>` 读出以 NUL 分隔的字段（启动参数、环境变量）。
fn proc_field(pid: u32, name: &str) -> Option<String> {
    let bytes = std::fs::read(format!("/proc/{pid}/{name}")).ok()?;
    Some(String::from_utf8_lossy(&bytes).to_string())
}

/// 重启引擎要用的一份"底稿"：它当初怎么被启动的，就照原样再启动一次。
struct Plan {
    argv: Vec<String>,
    env: Vec<(String, String)>,
}

/// 在引擎还活着的时候把它的启动参数和环境抄下来（它一退出 `/proc` 就没了）。
fn spawn_plan(data_dir: &Path) -> Result<Plan, String> {
    let pid = ipc_pid(data_dir).ok_or("ipc.json 里没有进程号，不重启（免得拉起第二个）")?;
    let argv: Vec<String> = proc_field(pid, "cmdline")
        .ok_or_else(|| format!("读不到 {pid} 的启动参数"))?
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    if argv.is_empty() {
        return Err("启动参数是空的，不重启".into());
    }
    let env = proc_field(pid, "environ")
        .unwrap_or_default()
        .split('\0')
        .filter_map(|kv| kv.split_once('='))
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    Ok(Plan { argv, env })
}

/// 请引擎自己退出：它会先把列表存盘，比直接杀掉安全。
async fn engine_exit(data_dir: &Path) -> Result<(), String> {
    let pid = ipc_pid(data_dir).ok_or("引擎没在跑")?;
    // `{"exit":true}` 是"保存后退出"，引擎多半不等应答就走了，所以不看应答内容。
    let _ = ask_raw(data_dir, &json!({ "exit": true })).await;
    for _ in 0..160 {
        if !proc_alive(pid) {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    Err("引擎 40 秒内没有退出".into())
}

/// 按抄下来的底稿重新拉起引擎，等它写出新的 `ipc.json` 才算成功。
async fn engine_start(plan: Plan, data_dir: &Path) -> Result<u32, String> {
    let pkg_var = plan
        .env
        .iter()
        .find(|(k, _)| k == "TRIM_PKGVAR")
        .map(|(_, v)| PathBuf::from(v));

    // 日志接着原来的写，出问题还能查；开不了就丢掉输出，绝不让它写满管道卡住。
    let log = pkg_var
        .as_ref()
        .and_then(|dir| {
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("app.log"))
                .ok()
        })
        .and_then(|file| file.try_clone().ok().map(|err| (file, err)));

    // 页面选的下载目录与远程开关以文件为准，不用底稿里那个：
    // 这两样引擎都只在启动时读一次，重启正是让它们生效的唯一时机。
    let ui = read_ui_cfg(data_dir);
    let argv = match &ui.downloads_dir {
        Some(dir) => with_downloads(plan.argv.clone(), dir),
        None => plan.argv.clone(),
    };

    // 独立进程组：停止脚本能连它自己的子进程一起收掉。
    let setsid = ["/usr/bin/setsid", "/bin/setsid"]
        .iter()
        .find(|p| Path::new(p).exists())
        .copied();

    let mut cmd = match setsid {
        // setsid <程序> <参数…>：程序名本身就是它的第一个参数。
        Some(setsid) => {
            let mut c = std::process::Command::new(setsid);
            c.args(&argv);
            c
        }
        None => {
            let mut c = std::process::Command::new(&argv[0]);
            c.args(&argv[1..]);
            c
        }
    };
    // 环境照引擎原来那份来（HOME、MDM_* 都在里面），不继承中间层自己的。
    cmd.env_clear();
    for (k, v) in &plan.env {
        cmd.env(k, v);
    }
    if let Some(dir) = &ui.downloads_dir {
        cmd.env("MDM_DOWNLOADS", dir);
    }
    // 引擎自带的远程控制一律关掉：它要先出配对码、由桌面窗口点"配对设备"，
    // 而这台机器上没有桌面窗口，配对根本走不通。远程访问改由中间层自己开端口（见下方）。
    cmd.env_remove("MDM_REMOTE");
    cmd.env("MDM_REMOTE", "off");
    cmd.stdin(std::process::Stdio::null());
    match log {
        Some((out, err)) => {
            cmd.stdout(std::process::Stdio::from(out));
            cmd.stderr(std::process::Stdio::from(err));
        }
        None => {
            cmd.stdout(std::process::Stdio::null());
            cmd.stderr(std::process::Stdio::null());
        }
    }

    let child = cmd.spawn().map_err(|e| format!("启动引擎失败：{e}"))?;
    let pid = child.id();

    // 子进程要有东西收尸，否则退出后会变成僵尸占着进程表。
    std::thread::spawn(move || {
        let mut child = child;
        let _ = child.wait();
    });

    if let Some(dir) = pkg_var {
        let run = dir.join("run");
        let _ = std::fs::create_dir_all(&run);
        let _ = std::fs::write(run.join("app.pid"), format!("{pid}\n"));
    }

    // 等它把 ipc.json 写出来并且端口真的能连上。
    for _ in 0..100 {
        if !proc_alive(pid) {
            return Err("引擎刚启动就退出了，请看应用日志".into());
        }
        if engine_alive(data_dir).await {
            return Ok(pid);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    Ok(pid)
}

/// 让设置生效：抄底稿 → 请它存盘退出 → 改设置 → 原样拉起。两项都是桥自己的，
/// 传 `None` 表示不动。
async fn apply_and_restart(
    cfg: &Config,
    patch: &serde_json::Map<String, Value>,
    downloads_dir: Option<String>,
    setup_done: Option<bool>,
) -> Result<Value, String> {
    // 远程开关归桥自己：摘出来存 fnos-ui.json，不能进 downloads.json。
    let mut engine_patch = patch.clone();
    let mut ui_patch = serde_json::Map::new();
    for key in ["remote_on", "remote_port", "remote_listen"] {
        if let Some(v) = patch.get(key) {
            ui_patch.insert(key.to_string(), clean_setting(key, v)?);
            engine_patch.remove(key);
        }
    }

    // 底稿必须在它退出前抄，退出后 /proc 就没了。
    // 引擎本来就没在跑（被杀过、刚装好）就跳过退出，写好文件等它下次起来读。
    let plan = spawn_plan(&cfg.data_dir).ok();
    if plan.is_some() {
        engine_exit(&cfg.data_dir).await?;
    }

    let mut ui = read_ui_cfg(&cfg.data_dir);
    if let Some(dir) = downloads_dir {
        ui.downloads_dir = Some(dir);
    }
    if let Some(done) = setup_done {
        ui.setup_done = done;
    }
    if let Some(v) = ui_patch.get("remote_on").and_then(Value::as_bool) {
        ui.remote_on = v;
    }
    if let Some(v) = ui_patch.get("remote_port").and_then(Value::as_u64) {
        ui.remote_port = v as u16;
    }
    if let Some(v) = ui_patch.get("remote_listen").and_then(Value::as_str) {
        ui.remote_listen = v.to_string();
    }
    write_ui_cfg(&cfg.data_dir, &ui).map_err(|e| format!("写不进桥设置：{e}"))?;
    // 保存位置可能刚变过：位置列表的缓存立刻作废，别让页面看到旧的「当前保存位置」。
    forget_places();
    let mut applied = patch_settings(cfg, &engine_patch)?;
    if !ui_patch.is_empty() {
        if let Some(obj) = applied.as_object_mut() {
            for (k, v) in ui_patch {
                obj.insert(k, v);
            }
        }
    }

    match plan {
        Some(plan) => {
            let pid = engine_start(plan, &cfg.data_dir).await?;
            Ok(json!({ "applied": applied, "pid": pid, "restart": true,
                       "downloads_dir": ui.downloads_dir }))
        }
        None => Ok(json!({ "applied": applied, "restart": false,
                           "downloads_dir": ui.downloads_dir,
                           "note": "引擎没在跑，改动等下次启动生效" })),
    }
}

/// 删除/移除：引擎要求先停任务（否则只回 `running: pause it first`），这里替用户停再重发。
async fn cmd_with_retry(data_dir: &Path, cmd: &Value) -> Result<Value, Failed> {
    let answer = ask(data_dir, cmd).await?;
    let action = cmd.get("action").and_then(Value::as_str).unwrap_or("");
    if action != "delete" && action != "remove" {
        return Ok(answer);
    }

    let mut done: Vec<u64> = answer
        .get("done")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_u64).collect())
        .unwrap_or_default();
    let mut skipped: Vec<Value> = answer
        .get("skipped")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    // 引擎自己说"要先暂停"的那些，才值得重试；别的（不存在、忙）重试也没用。
    let pausing = |s: &Value| {
        s.get("why")
            .and_then(Value::as_str)
            .is_some_and(|w| w.contains("pause it first"))
    };

    for _ in 0..6 {
        let ids: Vec<u64> = skipped
            .iter()
            .filter(|s| pausing(s))
            .filter_map(|s| s.get("id").and_then(Value::as_u64))
            .collect();
        if ids.is_empty() {
            break;
        }
        let _ = ask(data_dir, &json!({ "action": "pause", "ids": ids })).await;
        // 暂停不是瞬间完成的：让它停稳，再把删除重发一次。
        tokio::time::sleep(Duration::from_millis(400)).await;

        let mut again = cmd.clone();
        if let Some(obj) = again.as_object_mut() {
            obj.insert("ids".into(), json!(ids));
        }
        let retried = match ask(data_dir, &again).await {
            Ok(v) => v,
            Err(_) => break,
        };
        let more: Vec<u64> = retried
            .get("done")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_u64).collect())
            .unwrap_or_default();
        done.extend(more);
        skipped = retried
            .get("skipped")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
    }

    Ok(json!({ "done": done, "skipped": skipped }))
}

// ---------------------------------------------------------------- 访问密码
// 网关那扇门有飞牛的 SSO，远程端口这扇门没有：0.0.0.0 一开，局域网里任何设备
// 都能删任务、改设置。这里用一个口令 + 会话 Cookie 把它补上。

/// 迭代次数写进哈希串里，日后调参不会让已经设好的密码失效。
const PBKDF2_ROUNDS: u32 = 120_000;
/// 校验时能接受的迭代次数区间。下界是"别弱到一个不设防的程度"，上界是"别让人把
/// 哈希串里的数字改成天文数字，靠一次登录把线程算死"。正常生成的串永远在区间内。
const ROUNDS_MIN: u32 = 10_000;
const ROUNDS_MAX: u32 = 1_000_000;
/// 会话有效期 30 天。家里自己用，太短只会逼人天天输密码。
const SESSION_TTL: u64 = 30 * 24 * 3600;
/// 连错 5 次锁 60 秒：挡暴力猜，也不至于把自家人锁太久。
const LOGIN_TRIES: u32 = 5;
const LOGIN_LOCK: u64 = 60;
/// 密码最短长度。再短就没意义了。
const PASS_MIN: usize = 6;
const SESSION_COOKIE: &str = "mdm_sid";

fn to_hex(bytes: &[u8]) -> String {
    const D: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(D[(b >> 4) as usize] as char);
        s.push(D[(b & 0x0f) as usize] as char);
    }
    s
}

fn from_hex(s: &str) -> Option<Vec<u8>> {
    let b = s.as_bytes();
    if b.len() % 2 != 0 {
        return None;
    }
    let nib = |c: u8| -> Option<u8> {
        match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            b'A'..=b'F' => Some(c - b'A' + 10),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(b.len() / 2);
    for pair in b.chunks(2) {
        out.push(nib(pair[0])? << 4 | nib(pair[1])?);
    }
    Some(out)
}

fn random_bytes<const N: usize>() -> Option<[u8; N]> {
    // `fill` 是 SecureRandom 这个 trait 上的方法，得显式引进来。
    use ring::rand::SecureRandom as _;
    let rng = ring::rand::SystemRandom::new();
    let mut out = [0u8; N];
    rng.fill(&mut out).ok()?;
    Some(out)
}

/// 存口令只存哈希：`迭代次数$盐(hex):摘要(hex)`。盐 16 字节，PBKDF2-SHA256。
fn hash_password(pass: &str) -> Option<String> {
    let salt = random_bytes::<16>()?;
    let rounds = std::num::NonZeroU32::new(PBKDF2_ROUNDS)?;
    let mut out = [0u8; 32];
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA256,
        rounds,
        &salt,
        pass.as_bytes(),
        &mut out,
    );
    Some(format!("{PBKDF2_ROUNDS}${}:{}", to_hex(&salt), to_hex(&out)))
}

/// 校验口令。格式坏了就一律当"不对"，不给可区分的原因（免得被当成探测口）。
fn verify_password(stored: &str, pass: &str) -> bool {
    let Some((rounds, rest)) = stored.split_once('$') else {
        return false;
    };
    let Some((salt_hex, want_hex)) = rest.split_once(':') else {
        return false;
    };
    let Some(rounds) = rounds.parse::<u32>().ok().and_then(std::num::NonZeroU32::new) else {
        return false;
    };
    // 迭代次数是写在哈希串里的（这样日后调 PBKDF2_ROUNDS 不会让老口令失效），
    // 但校验时也不能无条件信它：把串里那个数字改成十亿，一次登录就能把工作线程
    // 卡死几十秒。给一个上下限，越界一律当格式坏了——正常生成的串永远落在区间内。
    if !(ROUNDS_MIN..=ROUNDS_MAX).contains(&rounds.get()) {
        return false;
    }
    let (Some(salt), Some(want)) = (from_hex(salt_hex), from_hex(want_hex)) else {
        return false;
    };
    if want.is_empty() {
        return false;
    }
    let mut got = vec![0u8; want.len()];
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA256,
        rounds,
        &salt,
        pass.as_bytes(),
        &mut got,
    );
    // 恒时间比较：别让耗时泄露"错在第几位"。
    // 不用 ring 的 verify_slices_are_equal——它在 0.17.14 里已标为废弃（内部函数，
    // 不保证没有旁路）。这里按字节异或累加，没有提前返回，长度也不同口径地一起比。
    got.len() == want.len()
        && got
            .iter()
            .zip(want.iter())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// 会话表：token → 过期时刻。只放内存，进程重启就都失效。
type SessionMap = std::collections::HashMap<String, u64>;
static SESSIONS: std::sync::Mutex<Option<SessionMap>> = std::sync::Mutex::new(None);

fn issue_session() -> Option<String> {
    // 32 字节随机，hex 之后 64 个字符，猜不出来。
    let token = to_hex(&random_bytes::<32>()?);
    let now = now_secs();
    let mut guard = lock(&SESSIONS);
    let map = guard.get_or_insert_with(SessionMap::new);
    // 顺手清掉过期的，别让表只涨不消。
    map.retain(|_, until| *until > now);
    map.insert(token.clone(), now + SESSION_TTL);
    Some(token)
}

fn session_ok(token: &str) -> bool {
    let now = now_secs();
    let mut guard = lock(&SESSIONS);
    let Some(map) = guard.as_mut() else {
        return false;
    };
    match map.get(token) {
        Some(until) if *until > now => true,
        Some(_) => {
            map.remove(token);
            false
        }
        None => false,
    }
}

fn drop_session(token: &str) {
    if let Some(map) = lock(&SESSIONS).as_mut() {
        map.remove(token);
    }
}

/// 改密码就把所有会话作废：别人手里那份旧 Cookie 立刻失效。
fn clear_sessions() {
    *lock(&SESSIONS) = None;
}

/// 登录失败计数。全局一把就够：单用户场景，按 IP 分反而能让攻击者换源绕开。
static LOGIN_FAILS: std::sync::Mutex<(u32, u64)> = std::sync::Mutex::new((0, 0));

fn login_locked() -> bool {
    lock(&LOGIN_FAILS).1 > now_secs()
}

fn note_login_fail() {
    let mut g = lock(&LOGIN_FAILS);
    let now = now_secs();
    if g.1 > now {
        return; // 已经在锁里，不累加也不延长。
    }
    g.0 = g.0.saturating_add(1);
    if g.0 >= LOGIN_TRIES {
        g.0 = 0;
        g.1 = now + LOGIN_LOCK;
    }
}

fn note_login_ok() {
    *lock(&LOGIN_FAILS) = (0, 0);
}

fn session_cookie(token: &str) -> String {
    // 默认走 http，所以不加 Secure（加了浏览器就不会带）；SameSite=Lax 挡住跨站携带。
    format!("{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL}")
}

fn expired_cookie() -> String {
    format!("{SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
}

fn cookie_value(req: &Request<Incoming>, name: &str) -> Option<String> {
    let raw = req.headers().get("cookie")?.to_str().ok()?;
    for part in raw.split(';') {
        let Some((k, v)) = part.trim().split_once('=') else {
            continue;
        };
        if k.trim() == name {
            let v = v.trim();
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

// ---------------------------------------------------------------- 远程访问
// 引擎自带的远程要在桌面窗口里配对出 8 位码，这台机器没有桌面，永远走不通。
// 所以由中间层自己开端口把这套页面发出去：打开就是完整界面，不用配对。

struct RemoteState {
    on: bool,
    port: u16,
    listening: bool,
    /// 这个端口是不是也认 https（自签证书）。
    tls: bool,
    error: Option<String>,
}

static REMOTE_TASK: std::sync::Mutex<Option<tokio::task::JoinHandle<()>>> =
    std::sync::Mutex::new(None);
static REMOTE_STATE: std::sync::Mutex<Option<RemoteState>> = std::sync::Mutex::new(None);

fn set_remote_state(st: RemoteState) {
    *lock(&REMOTE_STATE) = Some(st);
}

/// 本机在局域网里的地址：连 8.8.8.8 只是让内核选网卡，不发包；拿不到就退回 `/proc/net/fib_trie`。
fn lan_ip() -> Option<String> {
    let s = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("8.8.8.8:80").ok()?;
    if let Ok(a) = s.local_addr() {
        let ip = a.ip();
        if !ip.is_loopback() && !ip.is_unspecified() {
            return Some(ip.to_string());
        }
    }
    None
}

/// 兜底：从内核的转发表里挑一个像样的本机 IPv4（不含回环、docker 网桥）。
fn lan_ip_fallback() -> Option<String> {
    let text = std::fs::read_to_string("/proc/net/fib_trie").ok()?;
    let mut best: Option<String> = None;
    for line in text.lines() {
        let t = line.trim();
        let Some(rest) = t.strip_prefix("|-- ") else {
            continue;
        };
        let ip = rest.trim();
        let octets: Vec<&str> = ip.split('.').collect();
        if octets.len() != 4 || !octets.iter().all(|o| o.parse::<u8>().is_ok()) {
            continue;
        }
        let first: u8 = octets[0].parse().unwrap_or(0);
        let second: u8 = octets[1].parse().unwrap_or(0);
        if first == 127 || first == 0 {
            continue;
        }
        // 172.17–172.31 基本都是 docker/容器网段，不是给人访问的地址。
        if first == 172 && (17..=31).contains(&second) {
            continue;
        }
        // 192.168 / 10. / 172.16-31 优先，其余（比如公网 IP）排后面。
        let private = first == 10 || (first == 192 && second == 168) || first == 172;
        if private {
            return Some(ip.to_string());
        }
        if best.is_none() {
            best = Some(ip.to_string());
        }
    }
    best
}

fn remote_settings(data_dir: &Path) -> (bool, u16) {
    let ui = read_ui_cfg(data_dir);
    // 监听地址固定 0.0.0.0。老配置里的 127.0.0.1 一律忽略，否则表现是"远程打不开"。
    (ui.remote_on, ui.remote_port)
}

fn remote_state() -> Value {
    let st = lock(&REMOTE_STATE);
    let Some(s) = st.as_ref() else {
        return json!({ "on": false, "listening": false, "port": 0, "tls": false, "urls": [], "error": null });
    };
    let mut urls: Vec<String> = Vec::new();
    if s.on && s.listening {
        // 只给局域网地址：127 那种在本机之外没有意义，页面上一律不显示。
        if let Some(ip) = lan_ip().or_else(lan_ip_fallback) {
            urls.push(format!("http://{ip}:{}/", s.port));
            if s.tls {
                // 同一个端口也认 https：浏览器自己要换协议时也不至于打不开。
                urls.push(format!("https://{ip}:{}/", s.port));
            }
        }
    }
    json!({ "on": s.on, "listening": s.listening, "port": s.port,
            "tls": s.tls, "urls": urls, "error": s.error })
}

// ---------------------------------------------------------------- 远程端口的 HTTPS
// 地址栏只输 `IP:8463` 时浏览器会自动换 https，明文端口接不了 TLS 就是"打不开"。
// 所以同端口认两种协议：TLS 用自签证书接（点一次"继续前往"），其余照旧走明文。

/// 证书文件放数据目录，生成一次就用下去；IP 变了（换了网段）才重新生成。
fn cert_paths(data_dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
    (
        data_dir.join("remote-tls.crt"),
        data_dir.join("remote-tls.key"),
        data_dir.join("remote-tls.ips"),
    )
}

/// 生成一张自签证书，SAN 里放进本机所有像样的 IP，有效期十年。
fn gen_cert(ips: &[String]) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut params = rcgen::CertificateParams::default();
    params
        .distinguished_name
        .push(rcgen::DnType::CommonName, "Mister 下载管理器");
    for ip in ips {
        if let Ok(a) = ip.parse::<std::net::IpAddr>() {
            params.subject_alt_names.push(rcgen::SanType::IpAddress(a));
        }
    }
    let now = time::OffsetDateTime::now_utc();
    params.not_before = now - time::Duration::days(1);
    params.not_after = now + time::Duration::days(3650);
    let key = rcgen::KeyPair::generate().ok()?;
    let cert = params.self_signed(&key).ok()?;
    Some((cert.der().to_vec(), key.serialize_der()))
}

/// 读证书；没有、或者和当前 IP 对不上，就重新生成一份。
fn ensure_cert(data_dir: &Path) -> Option<(Vec<u8>, Vec<u8>)> {
    let (crt_p, key_p, ips_p) = cert_paths(data_dir);
    let ips: Vec<String> = {
        let mut v = local_ips();
        v.sort();
        v
    };
    let stamp = ips.join(",");
    let cached = std::fs::read(&crt_p)
        .ok()
        .zip(std::fs::read(&key_p).ok())
        .filter(|_| std::fs::read_to_string(&ips_p).is_ok_and(|s| s.trim() == stamp));
    if let Some(pair) = cached {
        return Some(pair);
    }
    let (crt, key) = gen_cert(&ips)?;
    let _ = std::fs::write(&crt_p, &crt);
    let _ = std::fs::write(&key_p, &key);
    let _ = std::fs::write(&ips_p, &stamp);
    log(&format!("已生成本机自签证书（IP：{stamp}）"));
    Some((crt, key))
}

/// 本机所有能给出去的 IPv4：局域网那个 + 回环（本机自己用 https 也不报错）。
fn local_ips() -> Vec<String> {
    let mut v = Vec::new();
    if let Some(ip) = lan_ip().or_else(lan_ip_fallback) {
        v.push(ip);
    }
    v.push("127.0.0.1".to_string());
    v.dedup();
    v
}

fn remote_tls_config(data_dir: &Path) -> Option<std::sync::Arc<rustls::ServerConfig>> {
    let (crt, key) = ensure_cert(data_dir)?;
    let certs = vec![rustls::pki_types::CertificateDer::from(crt)];
    let key = rustls::pki_types::PrivateKeyDer::Pkcs8(
        rustls::pki_types::PrivatePkcs8KeyDer::from(key),
    );
    let mut cfg = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .ok()?;
    // 只谈 HTTP/1.1：hyper 那套 auto builder 会自己选，但 ALPN 说清楚更稳。
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    Some(std::sync::Arc::new(cfg))
}

/// 一条连接跑完就结束：明文和 TLS 共用这一份，省得写两遍。
/// `trusted` 在这里是常量（远程端口永远为假），一路传给 `handle`。
async fn serve_conn<I>(io: I, cfg: Arc<Config>, trusted: bool)
where
    I: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin + 'static,
{
    let io = TokioIo::new(io);
    let service = service_fn(move |req: Request<Incoming>| {
        let cfg = cfg.clone();
        async move { Ok::<_, Infallible>(handle(req, cfg, trusted).await) }
    });
    let _ = hyper_util::server::conn::auto::Builder::new(TokioExecutor::new())
        .serve_connection(io, service)
        .await;
}

/// 按设置开/关/换端口。设置一改就调它，旧的先停掉再起新的。
fn remote_apply(cfg: &Arc<Config>) {
    if let Some(h) = lock(&REMOTE_TASK).take() {
        h.abort();
    }
    let (on, port) = remote_settings(&cfg.data_dir);
    if !on {
        set_remote_state(RemoteState {
            on: false,
            port,
            listening: false,
            tls: false,
            error: None,
        });
        log("远程访问已关闭");
        return;
    }
    // 没设密码就绝不监听。0.0.0.0 上的写接口能删文件，"打不开"远比"谁都能进"好。
    // 升级上来的老配置会落在这里：用户在网关里设一个密码，远程就自动开了。
    if read_ui_cfg(&cfg.data_dir).remote_pass.is_none() {
        let why = "还没有设置访问密码：先在设置里设一个，远程访问才会打开";
        log(&format!("远程访问没有开启：{why}"));
        set_remote_state(RemoteState {
            on: true,
            port,
            listening: false,
            tls: false,
            error: Some(why.to_string()),
        });
        return;
    }
    // 一律绑 0.0.0.0：局域网里任何设备都该能打开。
    let bind = "0.0.0.0".to_string();
    let inner = cfg.clone();
    // 证书失败不算致命：没有 https 就用明文，页面只给 http 地址。
    let tls_acceptor = remote_tls_config(&cfg.data_dir).map(tokio_rustls::TlsAcceptor::from);
    let tls_ready = tls_acceptor.is_some();
    let task = tokio::spawn(async move {
        let addr = format!("{bind}:{port}");
        // 重启时新进程可能比旧进程先起来，端口还没腾出来（同一个端口重开必然遇上）。
        // 这种情况下别一次就认输：等一会儿接着试，最多约 6 秒。
        let mut last_err: Option<std::io::Error> = None;
        let mut bound: Option<TcpListener> = None;
        for attempt in 0..24 {
            match TcpListener::bind(&addr).await {
                Ok(l) => {
                    bound = Some(l);
                    break;
                }
                Err(e) => {
                    let in_use = e.kind() == std::io::ErrorKind::AddrInUse;
                    last_err = Some(e);
                    if !in_use {
                        break;
                    }
                    if attempt == 0 {
                        log(&format!("端口 {port} 还被占着，等旧进程退出再试"));
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                }
            }
        }
        let listener = match bound {
            Some(l) => l,
            None => {
                let e = last_err;
                let why = match e {
                    Some(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                        format!("端口 {port} 被别的程序占着，换一个端口再试")
                    }
                    Some(e) => format!("端口 {port} 开不了：{e}"),
                    None => format!("端口 {port} 开不了"),
                };
                log(&format!("远程访问{why}"));
                set_remote_state(RemoteState {
                    on: true,
                    port,
                    listening: false,
                    tls: tls_ready,
                    error: Some(why),
                });
                return;
            }
        };
        log(&format!("远程访问已开启：{addr}（局域网内直接打开，不用配对）"));
        set_remote_state(RemoteState {
            on: true,
            port,
            listening: true,
            tls: tls_ready,
            error: None,
        });
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            let cfg = inner.clone();
            let tls = tls_acceptor.clone();
            tokio::spawn(async move {
                // 先偷看第一个字节再决定用什么协议：0x16 是 TLS 握手，其余当明文 HTTP。
                let mut head = [0u8; 1];
                match stream.peek(&mut head).await {
                    Ok(1) => {}
                    _ => return,
                }
                if head[0] == 0x16 {
                    let Some(acc) = tls else { return };
                    match acc.accept(stream).await {
                        Ok(s) => serve_conn(s, cfg, false).await,
                        Err(e) => log(&format!(
                            "有设备用 https 连进来，但握手没成：{e}（换成 http:// 再试）"
                        )),
                    }
                } else {
                    serve_conn(stream, cfg, false).await;
                }
            });
        }
    });
    *lock(&REMOTE_TASK) = Some(task);
}

// ---------------------------------------------------------------- 能用的位置
// 不让页面从 "/" 开始翻：只给现在存的位置、应用共享目录、用户授权目录、各存储卷。

/// 是不是存储卷名：`vol` + 纯数字。只判前缀会把 `volume1`、`voltest` 这类目录当成卷。
fn is_volume_name(name: &str) -> bool {
    name.strip_prefix("vol")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

fn volumes() -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    if let Ok(rd) = std::fs::read_dir("/") {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !is_volume_name(&name) {
                continue;
            }
            // `file_type()` 不跟随符号链接：`/vol9 -> /etc` 这种不会被当成存储卷。
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                out.push((name, e.path().display().to_string()));
            }
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn push_place(out: &mut Vec<Value>, seen: &mut Vec<String>, name: &str, path: &str, note: &str) {
    let p = Path::new(path);
    if !p.is_dir() {
        return;
    }
    let real = p
        .canonicalize()
        .map(|c| c.display().to_string())
        .unwrap_or_else(|_| path.to_string());
    if seen.iter().any(|s| s == &real) {
        return;
    }
    seen.push(real.clone());
    out.push(json!({
        "name": name, "path": real, "note": note, "writable": writable_probe(p)
    }));
}

/// 位置列表缓存 5 秒：一次翻目录会连问几次，每次真扫 `/vol*` 太浪费；改设置时主动清掉。
struct PlacesCache {
    key: String,
    at: u64,
    places: Vec<Value>,
}

static PLACES_CACHE: std::sync::Mutex<Option<PlacesCache>> = std::sync::Mutex::new(None);
const PLACES_TTL: u64 = 5;

/// 设置变了就清一次：换了保存位置、换了共享目录，列表就该跟着变。
fn forget_places() {
    *lock(&PLACES_CACHE) = None;
}

/// 用户能用的位置。
fn places(cfg: &Config) -> Vec<Value> {
    let key = cfg.data_dir.display().to_string();
    let now = now_secs();
    {
        let cache = lock(&PLACES_CACHE);
        if let Some(c) = cache.as_ref() {
            if c.key == key && now.saturating_sub(c.at) < PLACES_TTL {
                return c.places.clone();
            }
        }
    }
    let fresh = scan_places(cfg);
    *lock(&PLACES_CACHE) = Some(PlacesCache {
        key,
        at: now,
        places: fresh.clone(),
    });
    fresh
}

fn scan_places(cfg: &Config) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();

    let now = downloads_now(cfg);
    if !now.trim().is_empty() {
        push_place(&mut out, &mut seen, "当前保存位置", now.trim(), "现在文件就存在这儿");
    }
    if let Ok(v) = std::env::var("TRIM_DATA_SHARE_PATHS") {
        for p in v.split(':').map(str::trim).filter(|s| !s.is_empty()) {
            push_place(
                &mut out,
                &mut seen,
                "应用共享目录",
                p,
                "飞牛「文件管理」里能看到，默认就放这儿",
            );
        }
    }
    // 用户在原生选择器里授权过的目录（冒号分隔）。声明了 `trim.file.userAccess` 就得用上，
    // 否则刚授权的目录下次选时看不见。
    if let Ok(v) = std::env::var("TRIM_DATA_ACCESSIBLE_PATHS") {
        for p in v.split(':').map(str::trim).filter(|s| !s.is_empty()) {
            push_place(
                &mut out,
                &mut seen,
                "已授权目录",
                p,
                "你在飞牛里授权过的目录，可以直接放到这儿",
            );
        }
    }
    for (name, path) in volumes() {
        let note = format!("整个存储卷 {name}，里面的子文件夹随你挑");
        push_place(&mut out, &mut seen, &format!("存储卷 {name}"), &path, &note);
    }
    out
}

/// 只算"能用的位置"有哪些路径，不碰磁盘。
/// `in_place` 只需要这一份：它问的是"在不在里面"，与"能不能写"无关。
fn place_roots(cfg: &Config) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut seen: Vec<String> = Vec::new();

    let now = downloads_now(cfg);
    add_root(&mut roots, &mut seen, now.trim());
    for var in ["TRIM_DATA_SHARE_PATHS", "TRIM_DATA_ACCESSIBLE_PATHS"] {
        if let Ok(v) = std::env::var(var) {
            for p in v.split(':').map(str::trim).filter(|s| !s.is_empty()) {
                add_root(&mut roots, &mut seen, p);
            }
        }
    }
    for (_, path) in volumes() {
        add_root(&mut roots, &mut seen, &path);
    }
    roots
}

fn add_root(out: &mut Vec<PathBuf>, seen: &mut Vec<String>, path: &str) {
    if path.is_empty() {
        return;
    }
    let p = Path::new(path);
    if !p.is_dir() {
        return;
    }
    let Ok(real) = p.canonicalize() else {
        return;
    };
    let key = real.display().to_string();
    if seen.iter().any(|s| *s == key) {
        return;
    }
    seen.push(key);
    out.push(real);
}

/// 规范化一条「可能存在、也可能还没建」的绝对路径：
/// 从它自己往上找，直到某一层能 `canonicalize`（顺便解开符号链接），
/// 剩下还不存在的分量按字面拼回去并做词法归一（`.` 丢掉、`..` 退一层）。
/// 已经存在的路径结果与直接 `canonicalize()` 一致；不存在的路径也不会因为
/// `canonicalize` 失败被一律当成「不在位置里」——新建的子目录才检查得出来。
fn real_path(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let mut cur = path;
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let base = loop {
        if let Ok(real) = cur.canonicalize() {
            break real;
        }
        let parent = cur.parent()?;
        // 末段可能是 `..` 或 `.`——`file_name()` 对这两种返回 None，得按分量取。
        let last = cur.components().next_back()?;
        tail.push(last.as_os_str().to_os_string());
        cur = parent;
    };
    let mut out = base;
    for part in tail.into_iter().rev() {
        if part == "." {
            continue;
        }
        if part == ".." {
            out.pop();
            continue;
        }
        out.push(part);
    }
    Some(out)
}

/// 这个路径是不是在"能用的位置"里面（等于某个位置，或在它下面）。
/// 还不存在的路径按 `real_path` 的规范化结果判，用来在**建目录之前**就拦住越界。
fn in_place(cfg: &Config, path: &Path) -> bool {
    let Some(real) = real_path(path) else {
        return false;
    };
    // 两边都规范化 + 按分段比较：符号链接逃逸、`/vol11` 冒充 `/vol1` 都被挡住。
    place_roots(cfg)
        .iter()
        .any(|root| real == *root || real.starts_with(root))
}

// ---------------------------------------------------------------- 磁力链接的"解析中"
// 引擎要先取种子信息（最多 180 秒）才建任务，取不到只写日志，页面就是"提示成功但列表空"。
// 这里记下等待中的磁力，列表如实显示"解析中"，超时显示"解析失败"。

struct Pending {
    id: i64,
    url: String,
    name: String,
    hash: Option<String>,
    added: u64,
}

static PENDINGS: std::sync::Mutex<Vec<Pending>> = std::sync::Mutex::new(Vec::new());
static PENDING_SEQ: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(1);
/// 用户已经放弃的磁力（按 info hash 记，带一个记下来的时间）。
///
/// 引擎那支后台任务还在等元数据，万一它后来真把任务建出来了，这里替用户删掉——
/// 说"不等了"就该真的不等了。时间是必须的：这张表以前只增不减，一条永久记录就会
/// 把 `list_passthrough_ok()` 永久钉成 false（见那个函数的注释）。
static CANCELLED: std::sync::Mutex<Vec<(String, u64)>> = std::sync::Mutex::new(Vec::new());
/// 引擎自己等 180 秒，这里多给一点余量再判失败。
const LOOKUP_GIVE_UP: u64 = 190;

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// base32 写的 info hash 换成十六进制，好和引擎建出来的任务对上。
fn base32_hex(s: &str) -> Option<String> {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let (mut bits, mut n) = (0u64, 0u32);
    let mut out = String::new();
    for b in s.bytes() {
        let v = ALPHABET.iter().position(|c| c.eq_ignore_ascii_case(&b))? as u64;
        bits = ((bits << 5) | v) & 0xffff_ffff;
        n += 5;
        while n >= 8 {
            n -= 8;
            out.push_str(&format!("{:02x}", ((bits >> n) & 0xff) as u8));
        }
        bits &= if n == 0 { 0 } else { (1u64 << n) - 1 };
    }
    Some(out)
}

/// 磁力链接的 info hash（统一成小写十六进制）。
fn magnet_hash(url: &str) -> Option<String> {
    let q = url.trim().split_once('?').map(|(_, q)| q).unwrap_or("");
    for part in q.split('&') {
        let Some(v) = part.strip_prefix("xt=urn:btih:") else {
            continue;
        };
        let v = v.trim();
        if v.len() == 40 && v.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(v.to_ascii_lowercase());
        }
        if v.len() == 32 {
            return base32_hex(v).filter(|h| h.len() == 40);
        }
    }
    None
}

fn magnet_name(url: &str) -> String {
    let q = url.trim().split_once('?').map(|(_, q)| q).unwrap_or("");
    for part in q.split('&') {
        if let Some(v) = part.strip_prefix("dn=") {
            let v = percent_decode(v).replace('+', " ").trim().to_string();
            if !v.is_empty() {
                return v;
            }
        }
    }
    "磁力链接".to_string()
}

fn pending_add(url: &str) -> i64 {
    let id = -PENDING_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut list = lock(&PENDINGS);
    list.push(Pending {
        id,
        url: url.to_string(),
        name: magnet_name(url),
        hash: magnet_hash(url),
        added: now_secs(),
    });
    id
}

/// 把这几条"解析中"撤掉（用户删除了它们），返回真撤掉的那几个。
fn pending_take_ids(ids: &[i64]) -> Vec<i64> {
    let mut gone: Vec<i64> = Vec::new();
    let mut drop_hash: Vec<String> = Vec::new();
    {
        let mut list = lock(&PENDINGS);
        list.retain(|p| {
            if ids.contains(&p.id) {
                gone.push(p.id);
                if let Some(h) = &p.hash {
                    drop_hash.push(h.clone());
                }
                false
            } else {
                true
            }
        });
    }
    if !drop_hash.is_empty() {
        let at = now_secs();
        let mut c = lock(&CANCELLED);
        for h in drop_hash {
            if !c.iter().any(|(x, _)| *x == h) {
                c.push((h, at));
            }
        }
    }
    gone
}

/// 把用户已经放弃、却被引擎后来偷偷建出来的磁力任务清掉，并如实从列表里摘掉。
/// 只认 info hash：磁力任务建好后 url 里还带着它，所以对得上。
async fn drop_cancelled(data_dir: &Path, answer: Value) -> Value {
    let mut answer = answer;
    let hits: Vec<(i64, String)> = {
        let c = lock(&CANCELLED);
        if c.is_empty() {
            return answer;
        }
        answer
            .get("downloads")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|it| {
                        let url = it.get("url").and_then(Value::as_str)?;
                        let hash = magnet_hash(url)?;
                        if !c.iter().any(|(x, _)| *x == hash) {
                            return None;
                        }
                        Some((it.get("id").and_then(Value::as_i64)?, hash))
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    if hits.is_empty() {
        return answer;
    }
    let ids: Vec<i64> = hits.iter().map(|(id, _)| *id).collect();
    if let Some(items) = answer.get_mut("downloads").and_then(Value::as_array_mut) {
        items.retain(|it| !ids.contains(&it.get("id").and_then(Value::as_i64).unwrap_or(-1)));
    }
    // 让引擎真删掉（失败也不影响用户看到的列表：下一次列表还会撞上它，再试一遍）。
    let _ = cmd_with_retry(data_dir, &json!({ "action": "delete", "ids": ids })).await;
    {
        let mut c = lock(&CANCELLED);
        c.retain(|(h, _)| !hits.iter().any(|(_, x)| x == h));
    }
    answer
}

/// 把等待中的磁力并进列表：解析中的、超时失败的，都要看得见。
fn with_pending(answer: Value) -> Value {
    let mut answer = answer;

    // 对账：引擎里已经出现这条磁力（按 info hash 比）就把"解析中"这一行去掉。
    //
    // 这里只取 url 算 hash，不再把整个下载数组克隆一遍。原来那份 `items` 是深拷贝，
    // 而这个函数每收到一次列表请求就跑一次——页面每秒都在问，任务上千条时
    // 等于每秒白扔一份完整数组的内存和复制开销。
    {
        let hashes: Vec<String> = answer
            .get("downloads")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|i| i.get("url").and_then(Value::as_str))
                    .filter_map(magnet_hash)
                    .collect()
            })
            .unwrap_or_default();
        if !hashes.is_empty() {
            let mut list = lock(&PENDINGS);
            list.retain(|p| match &p.hash {
                Some(h) => !hashes.iter().any(|x| x == h),
                None => true,
            });
        }
    }

    let now = now_secs();
    let extra: Vec<Value> = {
        let list = lock(&PENDINGS);
        list.iter()
            .map(|p| {
                let waited = now.saturating_sub(p.added);
                let failed = waited >= LOOKUP_GIVE_UP;
                json!({
                    "id": p.id,
                    "file": p.name,
                    "url": p.url,
                    "path": "",
                    "status": if failed { "LookupFailed" } else { "Lookup" },
                    "size": Value::Null,
                    "downloaded": 0,
                    "speed": 0,
                    "added": Value::Null,
                    "category": "Torrents",
                    "error": if failed {
                        json!(format!(
                            "等了 {waited} 秒还没取到种子信息：可能没人做种，或者这台机器连不上 BT 网络"
                        ))
                    } else {
                        Value::Null
                    },
                    "left": Value::Null,
                    "exists": Value::Null,
                    "finished": Value::Null,
                    "kind": Value::Null,
                    "redownload": false,
                    "icon": Value::Null,
                })
            })
            .collect()
    };
    if !extra.is_empty() {
        // 只有真有待定的磁力时才碰这个数组。
        match answer.get_mut("downloads").and_then(Value::as_array_mut) {
            Some(items) => items.extend(extra),
            None => answer["downloads"] = json!(extra),
        }
    }
    answer
}

// ---------------------------------------------------------------- 入站校验

/// 一次请求的身份上下文：网关转发来的三个头。
/// 网关管"有没有登录"，业务权限归应用；本版只接通并留痕，不改权限行为。
#[derive(Default)]
struct Identity {
    id: Option<String>,
    admin: Option<bool>,
    name: Option<String>,
}

impl Identity {
    /// 取不到就给 None（直连远程端口时本来就没有这些头），不报错。
    fn read(req: &Request<Incoming>) -> Identity {
        let get = |name: &str| {
            req.headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        };
        Identity {
            id: get("x-trim-userid"),
            // 文档只保证管理员时带这个头；缺失不等于"不是管理员"，如实给 null。
            admin: get("x-trim-isadmin").map(|v| v.eq_ignore_ascii_case("true") || v == "1"),
            name: get("x-trim-username"),
        }
    }

    fn to_json(&self) -> Value {
        json!({ "id": self.id, "admin": self.admin, "name": self.name })
    }

    fn admin_text(&self) -> &'static str {
        match self.admin {
            Some(true) => "是",
            Some(false) => "否",
            None => "未知",
        }
    }

    fn label(&self) -> String {
        match (&self.name, &self.id) {
            (Some(n), Some(i)) => format!("{n}({i})"),
            (None, Some(i)) => i.clone(),
            (Some(n), None) => n.clone(),
            (None, None) => "未提供".to_string(),
        }
    }
}

/// 取一个值里的主机部分：`http://example.com:80` → `example.com`。
fn host_of(value: &str) -> Option<String> {
    let rest = value.split("//").nth(1).unwrap_or(value);
    let host = rest.split('/').next().unwrap_or("").trim();
    if host.is_empty() {
        return None;
    }
    // IPv6 带方括号、端口在方括号后面：拆端口时别把里面的冒号当分隔符。
    let base = match host.find(']') {
        Some(end) => &host[..=end],
        None => host.split(':').next().unwrap_or(host),
    };
    Some(base.to_ascii_lowercase())
}

/// 本机可能被访问到的名字与地址。
fn local_hosts() -> Vec<String> {
    let mut v = local_ips();
    v.push("localhost".into());
    v
}

/// 非管理员不能做的动作：只在"身份明确是普通用户"时生效，头缺失一律放行。
/// 远程端口与 `--tcp` 本来就没有身份头，判不出就拦等于自己挡死。
/// `msg` 按动作分开写，要告诉人下一步怎么做；`code` 固定 `forbidden-user`。
fn admin_only(who: &Identity, what: &str, msg: &str) -> Option<Response<Full<Bytes>>> {
    if who.admin != Some(false) {
        return None;
    }
    log(&format!("拒绝 {what} 用户={}（不是管理员）", who.label()));
    Some(fail(StatusCode::FORBIDDEN, code::FORBIDDEN_USER, msg))
}

/// 入站信任边界：跨站请求一律挡掉。
/// 远程端口（0.0.0.0:8463）绕开了网关的登录校验，一个恶意网页就能替用户删任务、改设置。
/// `trusted` 为真表示这扇门前面已经有人把过关（网关的 unix 套接字），此时只做 ①②：
/// 网关会改写 `Host`，拿它比 `Origin` 会误杀正常请求。
fn inbound_guard(req: &Request<Incoming>, trusted: bool) -> Option<Response<Full<Bytes>>> {
    let method = req.method().clone();
    // 只拦写请求：读不出秘密，页面本身也要照常打开。
    if method == Method::GET || method == Method::HEAD {
        return None;
    }

    // ① 写请求必须是 application/json：跨站伪造这个头必然触发预检，而这里不实现 OPTIONS、
    //    也不回 Access-Control-Allow-*，预检失败，请求发不出去。
    let is_json = req
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("application/json"));
    if !is_json {
        return Some(fail(
            StatusCode::BAD_REQUEST,
            code::BAD_REQUEST,
            "请求要带 Content-Type: application/json",
        ));
    }

    // ② `Sec-Fetch-Site` 由浏览器强制设置，页面脚本改不了，比 Origin 可靠。
    //    只放行 same-origin 与 none；头缺失放行，兼容老浏览器与 curl。
    if let Some(site) = req
        .headers()
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase())
    {
        if site != "same-origin" && site != "none" {
            return Some(forbidden(format!("不接受跨站请求（Sec-Fetch-Site: {site}）")));
        }
    }

    // ③ 走网关的请求到此为止：登录态网关已校验，同源也已确认。
    //    Origin/Host 比对只留给独立端口——拿被改写的 Host 去比会误挡。
    if trusted {
        return None;
    }

    // ④ 独立端口再兜一层：Origin 存在时主机必须是本机（兼容 127.0.0.1 与局域网 IP 混用）。
    if let Some(origin) = req.headers().get("origin").and_then(|v| v.to_str().ok()) {
        let origin = origin.trim();
        let req_host = req
            .headers()
            .get("host")
            .and_then(|v| v.to_str().ok())
            .and_then(host_of);
        let ok = match host_of(origin) {
            Some(oh) => Some(&oh) == req_host.as_ref() || local_hosts().iter().any(|h| *h == oh),
            None => false,
        };
        if !ok {
            return Some(forbidden(format!("不接受来自 {origin} 的请求")));
        }
    }
    None
}

// ---------------------------------------------------------------- 命令白名单

/// `/api/cmd` 允许的顶层字段：就是前端 `Command` 类型的全部字段，一个不多。
const CMD_KEYS: &[&str] = &[
    "url", "dir", "name", "category", "queue", "later", "silent", "start_queue", "action", "ids",
    "query",
];

/// `action` 的取值域：前端 `Command.action` 的六个值。
const CMD_ACTIONS: &[&str] = &["pause", "start", "remove", "delete", "start_queue", "stop_queue"];

/// 只放行前端真会发的那三类命令。价值不在防外部，而在把错误挡在桥这一层——
/// 引擎对怪命令只回一句模糊的话，排障全靠猜。
fn validate_cmd(cmd: &Value) -> Result<(), String> {
    let Some(obj) = cmd.as_object() else {
        return Err("请求必须是一个命令对象".into());
    };
    // 宁可报错，也不静默透传一个我们还没想清楚的字段。
    if let Some(unknown) = obj.keys().find(|k| !CMD_KEYS.contains(&k.as_str())) {
        return Err(format!("命令里有不认识的字段：{unknown}"));
    }

    if let Some(v) = obj.get("action") {
        let Some(action) = v.as_str() else {
            return Err("action 要是文字".into());
        };
        if !CMD_ACTIONS.contains(&action) {
            return Err(format!("不认识的 action：{action}"));
        }
    }

    if let Some(v) = obj.get("query") {
        const QUERIES: &[&str] = &["list", "peers"];
        let Some(query) = v.as_str() else {
            return Err("query 要是文字".into());
        };
        if !QUERIES.contains(&query) {
            return Err(format!("不认识的 query：{query}"));
        }
    }

    if let Some(v) = obj.get("ids") {
        let Some(ids) = v.as_array() else {
            return Err("ids 要是整数数组".into());
        };
        if ids.iter().any(|i| !i.is_i64() && !i.is_u64()) {
            return Err("ids 里必须都是整数".into());
        }
    }

    if let Some(v) = obj.get("url") {
        let Some(url) = v.as_str() else {
            return Err("url 要是文字".into());
        };
        let url = url.trim();
        // 只认引擎真会下的协议；`file://`、`javascript:` 这类一律挡掉。
        const OK: &[&str] = &["http://", "https://", "magnet:?", "ftp://"];
        if !OK.iter().any(|p| url.starts_with(p)) {
            return Err("只支持 http、https、ftp 和磁力链接".into());
        }
    }

    for key in ["later", "silent", "start_queue"] {
        if let Some(v) = obj.get(key) {
            if !v.is_boolean() {
                return Err(format!("{key} 要是 true/false"));
            }
        }
    }
    for key in ["dir", "name", "category", "queue"] {
        if let Some(v) = obj.get(key) {
            if !v.is_string() {
                return Err(format!("{key} 要是文字"));
            }
        }
    }

    if obj.get("url").is_none() && obj.get("action").is_none() && obj.get("query").is_none() {
        return Err("命令是空的：至少要有 url、action 或 query 之一".into());
    }
    Ok(())
}

/// 一条命令的结局。分两类是因为严重程度不同：引擎说"没做成"是业务失败
/// （HTTP 200 + ok:false），引擎连不上是链路故障（503）。
enum CmdErr {
    Engine { msg: String, code: String },
    Down(String),
}

/// 把一条命令真正交给引擎，并补齐只有桥这边才知道的状态
/// （磁力"解析中"、用户已放弃的磁力）。
///
/// `/api/cmd` 与 MCP 共用这一份。两处各写一遍，迟早会有一处忘了处理磁力，
/// 那种 bug 只会在"AI 加磁力链看不到进度"时暴露，排查很绕。
async fn exec_engine_cmd(cfg: &Config, cmd: &Value) -> Result<Value, CmdErr> {
    let is_magnet = cmd
        .get("url")
        .and_then(Value::as_str)
        .map(|u| u.trim().starts_with("magnet:?"))
        .unwrap_or(false);

    let answer = match cmd_with_retry(&cfg.data_dir, cmd).await {
        Ok(a) => a,
        Err(Failed::Down(why)) | Err(Failed::Refused(why)) => return Err(CmdErr::Down(why)),
    };

    // 引擎用 `{"error":…}` 表示"这条命令没做成"：如实转成失败，
    // 否则调用方会把失败当成功。
    if let Some(err) = answer.get("error").and_then(Value::as_str) {
        let code_str = answer
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or(code::ENGINE_ERROR)
            .to_string();
        return Err(CmdErr::Engine {
            msg: err.to_string(),
            code: code_str,
        });
    }

    // 磁力：引擎取到种子信息前不建任务，这里记一笔，页面立刻能看到"解析中"。
    // 引擎对这类命令只回 `ok`，只能按"是不是磁力"判；真建好了下次对账撤掉。
    let mut answer = answer;
    if is_magnet {
        let url = cmd.get("url").and_then(Value::as_str).unwrap_or("").trim();
        if !url.is_empty() {
            pending_add(url);
            if let Some(obj) = answer.as_object_mut() {
                obj.insert("pending".into(), json!(true));
            }
        }
    }

    if cmd.get("query").and_then(Value::as_str) == Some("list") {
        answer = with_pending(answer);
        // 用户已经放弃的磁力：要是引擎后来才把它建出来，这里替用户删掉。
        answer = drop_cancelled(&cfg.data_dir, answer).await;
    }
    Ok(answer)
}

/// 读请求体并解析 JSON，顺带兜住体积：先看 `Content-Length`，读取过程中再累计判一次
/// （chunked 没有长度）。`panic = "abort"` 下一个超大 body 就能打死桥。
async fn read_json(req: Request<Incoming>) -> Result<Value, Response<Full<Bytes>>> {
    if let Some(len) = req
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
    {
        if len > BODY_LIMIT as u64 {
            return Err(too_large());
        }
    }

    let mut body = req.into_body();
    let mut buf: Vec<u8> = Vec::new();
    while let Some(frame) = body.frame().await {
        let frame = match frame {
            Ok(f) => f,
            Err(_) => return Err(bad("读不到请求体".into())),
        };
        let Ok(chunk) = frame.into_data() else {
            continue;
        };
        if buf.len() + chunk.len() > BODY_LIMIT {
            return Err(too_large());
        }
        buf.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&buf).map_err(|e| bad(format!("请求不是 JSON：{e}")))
}

// ---------------------------------------------------------------- MCP
//
// 让 AI 直接管下载：把已有的 /api/cmd 能力包成 MCP 工具。
// 传输走 Streamable HTTP（POST /mcp 收 JSON-RPC 2.0），不另起进程——
// 它跟桥同生共死，飞牛上装完就有，不需要再单独部署一个服务。
//
// 认证与网页分开：网页密码给人输（Cookie），MCP 令牌给程序带（Bearer）。
// 两者互不影响，吊销一个不牵连另一个。

/// 应用版本。
///
/// 启动脚本会把打包时写进应用目录的版本号通过 `MDM_APP_VERSION` 传进来。
/// 原来这里是个硬编码常量，和 `packaging/fpk/manifest` 各写一份——
/// 升版时改了 manifest 忘了改它，MCP 报出去的版本就永远是旧的，而且没人会发现。
/// 现在只有 manifest 一处是权威，调试时（没有这个变量）回一个明显是调试的值。
fn app_version() -> String {
    std::env::var("MDM_APP_VERSION")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "0.0.0-dev".to_string())
}

/// 发版时只需要改 `packaging/fpk/manifest` 的 version，这里不用动。
const MCP_PATH: &str = "/mcp";
const MCP_TOKEN_FILE: &str = "mcp.json";

fn mcp_token_path(data_dir: &Path) -> PathBuf {
    data_dir.join(MCP_TOKEN_FILE)
}

fn read_mcp_token(data_dir: &Path) -> Option<String> {
    let bytes = std::fs::read(mcp_token_path(data_dir)).ok()?;
    let v: Value = serde_json::from_slice(&bytes).ok()?;
    v.get("token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn write_mcp_token(data_dir: &Path, token: Option<&str>) -> std::io::Result<()> {
    let path = mcp_token_path(data_dir);
    match token {
        Some(t) => write_atomic(&path, &serde_json::to_vec_pretty(&json!({ "token": t }))?),
        // 吊销就是删文件：留着空串会让"有没有令牌"的判断变得含糊。
        None => match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e),
        },
    }
}

/// 32 字节随机 → 64 位十六进制。够长，没必要上 JWT。
fn new_mcp_token() -> Option<String> {
    random_bytes::<32>().map(|b| to_hex(&b))
}

/// 恒时间比较：逐字节短路比会按"第几位不同"泄露时间差，令牌能被一位位试出来。
fn ct_eq(got: &str, want: &str) -> bool {
    got.len() == want.len()
        && got
            .as_bytes()
            .iter()
            .zip(want.as_bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// 这请求能不能用 MCP。走网关进来的直接放行（前面已过 SSO）；
/// 独立端口必须带 `Authorization: Bearer <令牌>`。
fn mcp_authed(req: &Request<Incoming>, cfg: &Config, trusted: bool) -> bool {
    if trusted {
        return true;
    }
    let Some(want) = read_mcp_token(&cfg.data_dir) else {
        return false;
    };
    let got = req
        .headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .and_then(|s| {
            s.strip_prefix("Bearer ")
                .or_else(|| s.strip_prefix("bearer "))
        })
        .map(str::trim)
        .unwrap_or("");
    ct_eq(got, &want)
}

fn rpc_result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

// ---- 人话化：AI 读数字不如读一句话，顺手也把上下文压住

fn human_bytes(n: f64) -> String {
    const UNIT: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut v = n.max(0.0);
    let mut i = 0;
    while v >= 1024.0 && i < UNIT.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{v:.0}{}", UNIT[i])
    } else {
        format!("{v:.1}{}", UNIT[i])
    }
}

fn human_left(sec: f64) -> String {
    let s = sec.max(0.0).round() as u64;
    if s < 60 {
        format!("{s}秒")
    } else if s < 3600 {
        format!("{}分{}秒", s / 60, s % 60)
    } else {
        format!("{}时{}分", s / 3600, (s % 3600) / 60)
    }
}

fn status_cn(s: &str) -> &'static str {
    match s {
        "Downloading" => "下载中",
        "Queued" => "排队中",
        "Stopped" => "已暂停",
        "Complete" => "已完成",
        "Error" => "出错",
        _ => "未知",
    }
}

fn want_status(filter: &str, s: &str) -> bool {
    match filter {
        "downloading" => s == "Downloading",
        "waiting" => s == "Queued",
        "paused" => s == "Stopped",
        "done" => s == "Complete",
        "error" => s == "Error",
        _ => true,
    }
}

/// 任务列表压成几行文字。整份 JSON 有十几个字段乘几十条，塞给模型纯属浪费上下文。
fn summarize_list(answer: &Value, filter: &str, limit: usize) -> String {
    let none: Vec<Value> = Vec::new();
    let items = answer
        .get("downloads")
        .and_then(Value::as_array)
        .unwrap_or(&none);
    let total = items.len();
    let total_speed = answer.get("speed").and_then(Value::as_f64).unwrap_or(0.0);
    let free = answer.get("free").and_then(Value::as_f64);

    let mut lines: Vec<String> = Vec::new();
    let mut shown = 0usize;
    for it in items {
        let st = it.get("status").and_then(Value::as_str).unwrap_or("");
        if !want_status(filter, st) {
            continue;
        }
        if shown >= limit {
            break;
        }
        shown += 1;

        let id = it.get("id").and_then(Value::as_i64).unwrap_or(0);
        let file = it
            .get("file")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("(未命名)");
        let got = it.get("downloaded").and_then(Value::as_f64).unwrap_or(0.0);
        let size = it.get("size").and_then(Value::as_f64);
        let speed = it.get("speed").and_then(Value::as_f64).unwrap_or(0.0);
        let left = it.get("left").and_then(Value::as_f64);

        let mut line = format!("#{id} [{}] {file}", status_cn(st));
        match size {
            Some(t) if t > 0.0 => line.push_str(&format!(
                " {:.1}%（{}/{}）",
                (got / t * 100.0).clamp(0.0, 100.0),
                human_bytes(got),
                human_bytes(t)
            )),
            _ => line.push_str(&format!(" 已下 {}", human_bytes(got))),
        }
        if st == "Downloading" && speed > 0.0 {
            line.push_str(&format!(" {}/s", human_bytes(speed)));
            if let Some(l) = left.filter(|l| *l > 0.0) {
                line.push_str(&format!("，剩 {}", human_left(l)));
            }
        }
        if let Some(e) = it
            .get("error")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            line.push_str(&format!("｜错误：{e}"));
        }
        if let Some(p) = it.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            line.push_str(&format!(" → {p}"));
        }
        lines.push(line);
    }

    let mut head = format!("共 {total} 个任务");
    if filter != "all" {
        head.push_str(&format!("，其中{} {shown} 个", filter_cn(filter)));
    }
    if total_speed > 0.0 {
        head.push_str(&format!("；当前总速度 {}/s", human_bytes(total_speed)));
    }
    if let Some(f) = free {
        head.push_str(&format!("；磁盘剩余 {}", human_bytes(f)));
    }

    if lines.is_empty() {
        return format!("{head}。没有符合条件的任务。");
    }
    let mut out = head;
    out.push('\n');
    out.push_str(&lines.join("\n"));
    if shown < total && filter == "all" {
        out.push_str(&format!("\n（只列了前 {shown} 个，可以用 status 过滤或调大 limit）"));
    }
    out
}

fn filter_cn(f: &str) -> &'static str {
    match f {
        "downloading" => "正在下载",
        "waiting" => "排队中",
        "paused" => "已暂停",
        "done" => "已完成",
        "error" => "出错",
        _ => "",
    }
}

/// 动作类命令的回执：做成了几个、哪几个没做成、为什么。
fn summarize_act(action: &str, answer: &Value) -> String {
    let verb = match action {
        "pause" => "暂停",
        "start" => "继续",
        "remove" => "移除",
        _ => "删除",
    };
    let done: Vec<i64> = answer
        .get("done")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_i64).collect())
        .unwrap_or_default();
    let skipped: Vec<String> = answer
        .get("skipped")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|s| {
                    let id = s.get("id").and_then(Value::as_i64).unwrap_or(0);
                    let why = s.get("why").and_then(Value::as_str).unwrap_or("原因不明");
                    format!("#{id}（{why}）")
                })
                .collect()
        })
        .unwrap_or_default();

    let mut out = format!("已{verb} {} 个任务", done.len());
    if !done.is_empty() {
        out.push_str("：");
        out.push_str(
            &done
                .iter()
                .map(|i| format!("#{i}"))
                .collect::<Vec<_>>()
                .join("、"),
        );
    }
    if !skipped.is_empty() {
        out.push_str(&format!("\n没做成 {} 个：{}", skipped.len(), skipped.join("、")));
    }
    if action == "delete" {
        out.push_str("\n（文件已一并删除，不可恢复）");
    }
    out
}

fn cmd_err_text(e: CmdErr) -> String {
    match e {
        CmdErr::Engine { msg, .. } => msg,
        CmdErr::Down(why) => format!("下载引擎没起来：{why}"),
    }
}

fn ids_arg(args: &Value) -> Result<Vec<i64>, String> {
    let arr = args
        .get("ids")
        .and_then(Value::as_array)
        .ok_or("ids 必须是整数数组")?;
    let mut out = Vec::with_capacity(arr.len());
    for v in arr {
        out.push(v.as_i64().ok_or("ids 里必须都是整数")?);
    }
    if out.is_empty() {
        return Err("ids 不能为空".into());
    }
    Ok(out)
}

/// 工具清单。名字统一 `mdm_` 前缀，描述写给模型看，别写给人看。
fn mcp_tools() -> Value {
    let ids_schema = json!({
        "type": "array",
        "items": { "type": "integer" },
        "minItems": 1,
        "description": "任务 id 列表。先调 mdm_list_downloads 拿到 id"
    });
    json!([
        {
            "name": "mdm_list_downloads",
            "description": "查看下载任务：进度、速度、剩余时间、状态、保存路径。\
                            要操作某个任务前，先用它拿 id。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "status": {
                        "type": "string",
                        "enum": ["all", "downloading", "waiting", "paused", "done", "error"],
                        "description": "只看某一种状态，默认 all"
                    },
                    "limit": {
                        "type": "integer", "minimum": 1, "maximum": 200,
                        "description": "最多返回几条，默认 50"
                    }
                }
            }
        },
        {
            "name": "mdm_add_download",
            "description": "添加一个下载任务。支持 http、https、ftp 和磁力链接（magnet:?）。\
                            不传 dir 就存到当前设置的下载目录。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "下载地址" },
                    "dir": { "type": "string", "description": "保存目录，可省略" },
                    "name": { "type": "string", "description": "另存文件名，可省略" },
                    "category": { "type": "string", "description": "分类，可省略" }
                },
                "required": ["url"]
            }
        },
        {
            "name": "mdm_pause_download",
            "description": "暂停任务。可以一次传多个 id。",
            "inputSchema": {
                "type": "object",
                "properties": { "ids": ids_schema.clone() },
                "required": ["ids"]
            }
        },
        {
            "name": "mdm_resume_download",
            "description": "继续（恢复）已暂停的任务。",
            "inputSchema": {
                "type": "object",
                "properties": { "ids": ids_schema.clone() },
                "required": ["ids"]
            }
        },
        {
            "name": "mdm_remove_download",
            "description": "把任务从列表里移除，已下载的文件保留在磁盘上。",
            "inputSchema": {
                "type": "object",
                "properties": { "ids": ids_schema.clone() },
                "required": ["ids"]
            }
        },
        {
            "name": "mdm_delete_download",
            "description": "删除任务并同时删除已下载的文件。不可恢复，调用前先跟用户确认。",
            "inputSchema": {
                "type": "object",
                "properties": { "ids": ids_schema.clone() },
                "required": ["ids"]
            }
        },
        {
            "name": "mdm_queue_control",
            "description": "开或停整个下载队列。stop 之后所有任务都会停下来，start 才继续。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["start", "stop"] }
                },
                "required": ["action"]
            }
        },
        {
            "name": "mdm_connection_detail",
            "description": "看某个任务的连接明细：对端地址、客户端、收发字节、协议、tracker 列表。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "integer", "description": "任务 id" }
                },
                "required": ["id"]
            }
        },
        {
            "name": "mdm_get_settings",
            "description": "读当前下载设置：并发数、限速、代理、保存目录等。",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "mdm_browse_directory",
            "description": "列出某个目录下的子目录，用来挑保存位置。不传 path 就从默认位置开始。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "要看的目录，可省略" }
                }
            }
        }
    ])
}

/// 执行一个工具。返回给模型看的文字；失败也走文字，由外层标 isError。
async fn mcp_call(cfg: &Config, name: &str, args: &Value, who: &Identity) -> Result<String, String> {
    match name {
        "mdm_list_downloads" => {
            let cmd = json!({ "query": "list" });
            let answer = exec_engine_cmd(cfg, &cmd).await.map_err(cmd_err_text)?;
            let status = args
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("all")
                .trim();
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(50)
                .clamp(1, 200) as usize;
            Ok(summarize_list(&answer, status, limit))
        }

        "mdm_add_download" => {
            let url = args
                .get("url")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("缺少 url")?;

            let mut cmd = json!({ "url": url });
            // 显式传进来的 dir 是不可信输入（MCP 后面可能坐着任何一个客户端），
            // 验法和网页那条路完全一样；默认目录来自配置，不重复验。
            let asked = args
                .get("dir")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let dir = match asked {
                Some(d) => Some(
                    check_download_dir(cfg, d)
                        .map_err(|(why, _)| why)?
                        .display()
                        .to_string(),
                ),
                None => {
                    let d = downloads_now(cfg);
                    if d.trim().is_empty() {
                        None
                    } else {
                        Some(d)
                    }
                }
            };
            if let Some(d) = dir {
                cmd["dir"] = json!(d);
            }
            if let Some(v) = args
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                cmd["name"] = json!(v);
            }
            if let Some(v) = args
                .get("category")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                cmd["category"] = json!(v);
            }
            // 复用网页那套校验：不让 file://、javascript: 这类混进来。
            validate_cmd(&cmd)?;

            let answer = exec_engine_cmd(cfg, &cmd).await.map_err(cmd_err_text)?;
            let pending = answer
                .get("pending")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let id = answer.get("id").and_then(Value::as_i64);
            if pending {
                Ok("已接受磁力链接，正在解析种子信息。稍后用 mdm_list_downloads 能看到它。"
                    .to_string())
            } else if let Some(id) = id {
                Ok(format!("已添加，任务 id 是 #{id}。"))
            } else {
                Ok("已添加到下载队列。".into())
            }
        }

        "mdm_pause_download" | "mdm_resume_download" | "mdm_remove_download"
        | "mdm_delete_download" => {
            let action = match name {
                "mdm_pause_download" => "pause",
                "mdm_resume_download" => "start",
                "mdm_remove_download" => "remove",
                _ => "delete",
            };
            // 与 /api/cmd 同一条规矩：删除/移除只给管理员。MCP 走网关时同样带着
            // 身份头，非管理员登录用户不能让模型替他删任务；身份头缺失仍放行
            // （与 admin_only 一致，远程端口与 --tcp 本来就没有身份头）。
            if matches!(action, "delete" | "remove") && who.admin == Some(false) {
                let what = if action == "delete" { "删除任务" } else { "移除任务" };
                log(&format!("拒绝 {what}（MCP） 用户={}（不是管理员）", who.label()));
                return Err("只有管理员能删除任务".into());
            }
            let ids = ids_arg(args)?;
            let cmd = json!({ "action": action, "ids": ids });
            let answer = exec_engine_cmd(cfg, &cmd).await.map_err(cmd_err_text)?;
            Ok(summarize_act(action, &answer))
        }

        "mdm_queue_control" => {
            let raw = args.get("action").and_then(Value::as_str).unwrap_or("");
            let action = match raw {
                "start" | "start_queue" => "start_queue",
                "stop" | "stop_queue" => "stop_queue",
                _ => return Err("action 只能是 start 或 stop".into()),
            };
            let cmd = json!({ "action": action });
            exec_engine_cmd(cfg, &cmd).await.map_err(cmd_err_text)?;
            Ok(if action == "start_queue" {
                "队列已开始，任务会依次继续。".into()
            } else {
                "队列已停止，所有任务都暂停了。".into()
            })
        }

        "mdm_connection_detail" => {
            let id = args
                .get("id")
                .and_then(Value::as_i64)
                .ok_or("缺少 id（整数）")?;
            let cmd = json!({ "query": "peers", "ids": [id] });
            let answer = exec_engine_cmd(cfg, &cmd).await.map_err(cmd_err_text)?;
            Ok(summarize_peers(id, &answer))
        }

        "mdm_get_settings" => {
            let v = read_settings(cfg)?;
            serde_json::to_string_pretty(&v).map_err(|e| format!("转不成文本：{e}"))
        }

        "mdm_browse_directory" => {
            let raw = args
                .get("path")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let start = match raw {
                Some(p) => p.to_string(),
                None => places(cfg)
                    .first()
                    .and_then(|p| p.get("path"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .ok_or("这台机器上还没有可用的下载位置")?,
            };
            let resolved = resolve_dir(&start)?;
            if !in_place(cfg, &resolved) {
                return Err("这个位置不是给下载用的：只能在自己的存储卷或应用共享目录里选".into());
            }
            let v = list_dirs(&resolved)?;
            serde_json::to_string_pretty(&v).map_err(|e| format!("转不成文本：{e}"))
        }

        other => Err(format!("没有这个工具：{other}")),
    }
}

fn summarize_peers(id: i64, answer: &Value) -> String {
    let none: Vec<Value> = Vec::new();
    let peers = answer.get("peers").and_then(Value::as_array).unwrap_or(&none);
    if peers.is_empty() {
        let mut out = format!("任务 #{id} 当前没有连接。");
        if let Some(e) = answer.get("error").and_then(Value::as_str) {
            out.push_str(&format!("\n说明：{e}"));
        }
        return out;
    }
    let mut out = format!("任务 #{id} 有 {} 个连接：", peers.len());
    for p in peers.iter().take(60) {
        let addr = p.get("addr").and_then(Value::as_str).unwrap_or("?");
        let client = p.get("client").and_then(Value::as_str).unwrap_or("未知客户端");
        let got = p.get("fetched").and_then(Value::as_f64).unwrap_or(0.0);
        let sent = p.get("uploaded").and_then(Value::as_f64).unwrap_or(0.0);
        let kind = p.get("kind").and_then(Value::as_str).unwrap_or("");
        out.push_str(&format!(
            "\n· {addr}｜{client}{}｜收 {} 发 {}",
            if kind.is_empty() {
                String::new()
            } else {
                format!("｜{kind}")
            },
            human_bytes(got),
            human_bytes(sent)
        ));
    }
    if peers.len() > 60 {
        out.push_str(&format!("\n（只列了前 60 个，共 {} 个）", peers.len()));
    }
    if let Some(ts) = answer.get("trackers").and_then(Value::as_array) {
        if !ts.is_empty() {
            out.push_str(&format!("\ntracker {} 个", ts.len()));
        }
    }
    out
}

/// 处理一条 JSON-RPC 消息。返回 None 表示这是通知，不该有回应。
async fn mcp_handle_one(cfg: &Config, msg: &Value, who: &Identity) -> Option<Value> {
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

    // 通知（没有 id）：notifications/initialized、notifications/cancelled 之类，收下就完事。
    let Some(id) = msg.get("id").cloned() else {
        return None;
    };

    let result = match method {
        "initialize" => {
            let want = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("");
            const KNOWN: &[&str] = &["2024-11-05", "2025-03-26", "2025-06-18"];
            let ver = if KNOWN.contains(&want) {
                want
            } else {
                "2025-06-18"
            };
            json!({
                "protocolVersion": ver,
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": "mdm-download-manager",
                    "version": app_version()
                },
                "instructions": "这是飞牛 NAS 上的 MDM 下载管理器。\
                                 动手之前先用 mdm_list_downloads 看清现状，拿到任务 id 再操作。"
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({ "tools": mcp_tools() }),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match mcp_call(cfg, name, &args, who).await {
                Ok(text) => json!({
                    "content": [{ "type": "text", "text": text }],
                    "isError": false
                }),
                // 工具执行失败按规范放进 result，不占 JSON-RPC 的 error。
                Err(why) => json!({
                    "content": [{ "type": "text", "text": why }],
                    "isError": true
                }),
            }
        }
        _ => return Some(rpc_error(id, -32601, &format!("没有这个方法：{method}"))),
    };
    Some(rpc_result(id, result))
}

/// MCP 的 HTTP 门。客户端要 JSON 给 JSON，要 SSE 就给一条 message 事件。
async fn serve_mcp(
    req: Request<Incoming>,
    cfg: &Config,
    trusted: bool,
    who: &Identity,
) -> Response<Full<Bytes>> {
    // 先看授权再读 body：读 body 会把请求消化掉，之后取不到请求头。
    if !mcp_authed(&req, cfg, trusted) {
        let mut resp = json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "ok": false, "code": "mcp-unauthorized", "error": "缺少或错误的 MCP 访问令牌" }),
        );
        // 带上这个头，客户端才知道该去要令牌。
        resp.headers_mut().insert(
            "www-authenticate",
            hyper::header::HeaderValue::from_static("Bearer realm=\"mdm\""),
        );
        return resp;
    }

    let method = req.method().clone();
    if method != Method::POST {
        // 我们不主动推消息，所以不提供 GET 的 SSE 长连接。规范允许服务端拒绝。
        return wrong_method("MCP 只接受 POST");
    }

    let accept_sse = req
        .headers()
        .get("accept")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_ascii_lowercase().contains("text/event-stream"))
        .unwrap_or(false);

    let body: Value = match read_json(req).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    let out = if let Some(batch) = body.as_array() {
        // JSON-RPC 允许批量：逐条处理，通知不占位。
        let mut items = Vec::new();
        for one in batch {
            if let Some(v) = mcp_handle_one(cfg, one, who).await {
                items.push(v);
            }
        }
        if items.is_empty() {
            return Response::builder()
                .status(StatusCode::ACCEPTED)
                .body(Full::new(Bytes::new()))
                .unwrap_or_else(|_| json_response(StatusCode::OK, json!({})));
        }
        Value::Array(items)
    } else {
        match mcp_handle_one(cfg, &body, who).await {
            Some(v) => v,
            // 全是通知：按规范回 202，不带内容。
            None => {
                return Response::builder()
                    .status(StatusCode::ACCEPTED)
                    .body(Full::new(Bytes::new()))
                    .unwrap_or_else(|_| json_response(StatusCode::OK, json!({})))
            }
        }
    };

    if accept_sse {
        let data = serde_json::to_string(&out).unwrap_or_else(|_| "{}".into());
        return Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "text/event-stream")
            .header("cache-control", "no-store")
            .body(Full::new(Bytes::from(format!("event: message\ndata: {data}\n\n"))))
            .unwrap_or_else(|_| json_response(StatusCode::OK, out));
    }
    json_response(StatusCode::OK, out)
}

// ---------------------------------------------------------------- HTTP

/// 远程端口的门禁：除了登录接口和探活，/api/* 一律要有有效会话。
/// 静态文件不管——页面本身得先能发出来，密码框才有地方画。
fn require_auth(
    req: &Request<Incoming>,
    cfg: &Config,
    path: &str,
) -> Option<Response<Full<Bytes>>> {
    if !path.starts_with("/api/") || path == "/api/auth" {
        return None;
    }
    // 健康检查的「只问进程活没活」那半边免鉴权，方便外部的探活脚本直接打；
    // 「顺带查引擎」那半边（engine=1）要过密码——否则谁都能把这条免鉴权的地址
    // 当杠杆，让桥不停去连引擎。
    if path == "/api/health" {
        let wants_engine = req
            .uri()
            .query()
            .map(|q| q.split('&').any(|kv| kv == "engine=1"))
            .unwrap_or(false);
        if !wants_engine {
            return None;
        }
    }
    // 没设密码：远程监听本来就不会开。能走到这儿说明配置被人手改过，一律拒绝。
    if read_ui_cfg(&cfg.data_dir).remote_pass.is_none() {
        return Some(json_response(
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "code": code::NO_PASSWORD, "error": "还没设置访问密码" }),
        ));
    }
    match cookie_value(req, SESSION_COOKIE) {
        Some(token) if session_ok(&token) => None,
        _ => Some(json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "ok": false, "code": code::AUTH_REQUIRED, "error": "要先输入访问密码" }),
        )),
    }
}

/// 处理一次请求。`trusted` 为真表示这扇门前面已经有人把过关（飞牛网关的 unix 套接字，
/// 进来前已经过 SSO）；为假就是裸奔的远程端口，必须过密码这一关。
async fn handle(req: Request<Incoming>, cfg: Arc<Config>, trusted: bool) -> Response<Full<Bytes>> {
    // 入站信任边界：跨站的请求在预检阶段就被浏览器挡住，这里再拦一道。
    // 走网关的请求少一道 Origin 比对（见 inbound_guard 的注释）。
    if let Some(reject) = inbound_guard(&req, trusted) {
        return reject;
    }
    // 网关转发过来的身份头：取不到就是 null，只在"明确不是管理员"时拦四类动作。
    let who = Identity::read(&req);

    // 网关把前缀一起转发过来（GET /app/cn-dimonvic-mdm/…），这里去掉它。
    let raw_path = req.uri().path().to_string();
    let method = req.method().clone();

    // 写请求留一条审计痕迹：谁动了什么。GET 不记，免得每秒一次的轮询把日志刷满。
    if method != Method::GET && method != Method::HEAD && raw_path.contains("/api/") {
        log(&format!(
            "{method} {raw_path} 用户={} 管理员={}",
            who.label(),
            who.admin_text()
        ));
    }

    // MCP 有两个入口：网关下是 /app/cn-dimonvic-mdm/mcp（下面 strip_prefix 会剥成 /mcp），
    // 独立端口就是 /mcp。后者不在网关前缀里，得单独认一下，否则会被当成未知路径。
    let path = if raw_path == MCP_PATH {
        raw_path.clone()
    } else {
        match strip_prefix(&raw_path, &cfg.prefix) {
            Some(p) => p,
            // 兜底：万一某个版本的网关在转发时把前缀自己剥掉了，页面也别整站 404。
            None if looks_like_ours(&raw_path) => raw_path.clone(),
            None => return not_found("没有这个路径"),
        }
    };

    // 根路径缺结尾斜杠就补齐：页面资源是相对路径，按 /app/cn-dimonvic-mdm 解析会跑成 /app/assets/…，整站白屏。
    if path == "/" && !raw_path.ends_with('/') {
        let query = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();
        return Response::builder()
            .status(StatusCode::FOUND)
            .header("location", format!("{raw_path}/{query}"))
            .header("cache-control", "no-store")
            .body(Full::new(Bytes::new()))
            .unwrap_or_else(|_| Response::new(Full::new(Bytes::new())));
    }

    // 远程端口要密码。静态文件不拦：页面得先加载出来，才能显示那个密码框。
    if !trusted {
        if let Some(reject) = require_auth(&req, &cfg, &path) {
            return reject;
        }
    }

    // MCP 自带令牌认证，不走网页那套 Cookie，所以放在 require_auth 之后单独处理。
    if path == MCP_PATH {
        return serve_mcp(req, &cfg, trusted, &who).await;
    }

    match path.as_str() {
        "/api/auth" => {
            // 页面进来先问一次：要不要密码、当前算不算已登录。
            let ui = read_ui_cfg(&cfg.data_dir);
            if method == Method::GET {
                let authed = cookie_value(&req, SESSION_COOKIE).is_some_and(|t| session_ok(&t));
                return json_response(
                    StatusCode::OK,
                    json!({ "ok": true, "answer": {
                        // 走网关进来时，前面已经过飞牛的 SSO，别再问一次网页密码——
                        // 同一个窗口里被问两遍密码，谁都会觉得这功能有病。
                        "need": ui.remote_pass.is_some() && !trusted,
                        "authed": authed || trusted,
                        "locked": login_locked(),
                    }}),
                );
            }
            if method != Method::POST {
                return wrong_method("请用 GET 或 POST");
            }
            // Cookie 要在读 body 之前取：`read_json` 会把请求消化掉，之后读不到头。
            let current = cookie_value(&req, SESSION_COOKIE);
            let body: Value = match read_json(req).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };

            // 退出登录：把手里这张票作废。
            if body.get("logout").and_then(Value::as_bool) == Some(true) {
                if let Some(token) = current.as_deref() {
                    drop_session(token);
                }
                return with_set_cookie(
                    json_response(StatusCode::OK, json!({ "ok": true, "answer": { "authed": false } })),
                    &expired_cookie(),
                );
            }

            if login_locked() {
                return json_response(
                    StatusCode::TOO_MANY_REQUESTS,
                    json!({ "ok": false, "code": code::TOO_MANY_TRIES,
                            "error": "密码连错了几次，等一分钟再试" }),
                );
            }
            let Some(stored) = ui.remote_pass.as_ref() else {
                return json_response(
                    StatusCode::FORBIDDEN,
                    json!({ "ok": false, "code": code::NO_PASSWORD, "error": "还没设置访问密码" }),
                );
            };
            let pass = body.get("password").and_then(Value::as_str).unwrap_or("");
            if pass.is_empty() {
                return bad("密码是空的".into());
            }
            if !verify_password(stored, pass) {
                note_login_fail();
                return json_response(
                    StatusCode::UNAUTHORIZED,
                    json!({ "ok": false, "code": code::BAD_PASSWORD, "error": "密码不对" }),
                );
            }
            note_login_ok();
            let Some(token) = issue_session() else {
                return fail(StatusCode::INTERNAL_SERVER_ERROR, code::BAD_REQUEST, "生不成登录凭据");
            };
            let resp = json_response(
                StatusCode::OK,
                json!({ "ok": true, "answer": { "authed": true } }),
            );
            return with_set_cookie(resp, &session_cookie(&token));
        }
        "/api/health" => {
            // 分两半：不带参数只说进程活着（给外部探活用，不碰引擎、不读磁盘）；
            // 带 engine=1 才真连一下引擎（ipc.json 会在引擎退出后留下来，光看文件不准）。
            //
            // 以前这里无条件 engine_alive()，而这条地址又免鉴权：谁都能拿它当杠杆，
            // 让桥不停地去连引擎。现在多花的那一步挪到密码后面。
            let wants_engine = req
                .uri()
                .query()
                .map(|q| q.split('&').any(|kv| kv == "engine=1"))
                .unwrap_or(false);
            if !wants_engine {
                return json_response(
                    StatusCode::OK,
                    json!({ "ok": true, "version": app_version() }),
                );
            }
            return json_response(
                StatusCode::OK,
                json!({ "ok": true, "engine": engine_alive(&cfg.data_dir).await }),
            );
        }
        "/api/mcp" => {
            // 页面这边只管令牌：生成、查看状态、吊销。真正干活的是 /mcp。
            let token = read_mcp_token(&cfg.data_dir);
            if method == Method::GET {
                let ui = read_ui_cfg(&cfg.data_dir);
                return json_response(
                    StatusCode::OK,
                    json!({ "ok": true, "answer": {
                        "enabled": token.is_some(),
                        // 只露前 8 位：够确认"是哪一张"，露全了等于把令牌贴在屏幕上。
                        "hint": token.as_ref().map(|t| t.chars().take(8).collect::<String>()),
                        "path": MCP_PATH,
                        "remote_port": ui.remote_port,
                    }}),
                );
            }
            if method != Method::POST {
                return wrong_method("请用 GET 或 POST");
            }
            // 令牌等于 AI 的钥匙，只有管理员能发。
            if let Some(reject) =
                admin_only(&who, "管理 AI 接入令牌", "只有管理员能管理 AI 接入令牌")
            {
                return reject;
            }
            let body: Value = match read_json(req).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };

            if body.get("revoke").and_then(Value::as_bool) == Some(true) {
                if let Err(e) = write_mcp_token(&cfg.data_dir, None) {
                    return fail(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        code::BAD_REQUEST,
                        &format!("撤不掉令牌：{e}"),
                    );
                }
                log("MCP 令牌已吊销");
                return json_response(
                    StatusCode::OK,
                    json!({ "ok": true, "answer": { "enabled": false } }),
                );
            }

            // 生成新令牌。明文只在这里回一次，之后库里也只有它——
            // 这是 API key 的常规做法：不存哈希，因为要能参与比对，也方便用户重贴。
            let Some(fresh) = new_mcp_token() else {
                return fail(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    code::BAD_REQUEST,
                    "生不成随机令牌",
                );
            };
            if let Err(e) = write_mcp_token(&cfg.data_dir, Some(&fresh)) {
                return fail(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    code::BAD_REQUEST,
                    &format!("存不下令牌：{e}"),
                );
            }
            log("MCP 令牌已生成");
            return json_response(
                StatusCode::OK,
                json!({ "ok": true, "answer": { "enabled": true, "token": fresh } }),
            );
        }
        "/api/tracker-list" => {
            // 公共 tracker 列表这一项，页面需要两样东西：
            //   GET  —— 现在生效的地址是什么、引擎上次取到没有、取到几条；
            //   POST —— 拿一个地址**在这台 NAS 上**真去取一次，回答"这个镜像通不通"。
            // 分开的理由：GET 只读本地文件，永远秒回；POST 要联网，可能十几秒。
            if method == Method::GET {
                let settings = read_settings(&cfg).ok();
                let saved = settings
                    .as_ref()
                    .and_then(|s| s.get("torrent_public_trackers_url"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_owned();
                let enabled = settings
                    .as_ref()
                    .and_then(|s| s.get("torrent_public_trackers"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let url = if saved.is_empty() {
                    DEFAULT_TRACKER_LIST.to_string()
                } else {
                    saved.clone()
                };
                return json_response(
                    StatusCode::OK,
                    json!({ "ok": true, "answer": {
                        "enabled": enabled,
                        "url": url,
                        "default": DEFAULT_TRACKER_LIST,
                        // 用户是不是自己填过：页面据此决定「恢复默认」要不要可点。
                        "custom": !saved.is_empty(),
                        // 引擎自己的那份缓存，只读。
                        "cache": read_tracker_cache(&cfg.data_dir),
                    }}),
                );
            }
            if method != Method::POST {
                return wrong_method("请用 GET 或 POST");
            }
            if let Some(reject) = admin_only(
                &who,
                "测试 tracker 列表地址",
                "只有管理员能测试 tracker 列表地址",
            ) {
                return reject;
            }
            let body: Value = match read_json(req).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let raw = body
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_owned();
            let url = if raw.is_empty() {
                DEFAULT_TRACKER_LIST.to_string()
            } else {
                raw
            };
            let lower = url.to_ascii_lowercase();
            if !(lower.starts_with("http://") || lower.starts_with("https://")) {
                return json_response(
                    StatusCode::OK,
                    json!({ "ok": false, "code": code::BAD_REQUEST,
                            "error": "地址要以 http:// 或 https:// 开头" }),
                );
            }
            return match probe_tracker_list(url.clone()).await {
                Ok((count, sample)) => json_response(
                    StatusCode::OK,
                    json!({ "ok": true, "answer": {
                        "url": url, "count": count, "sample": sample,
                    }}),
                ),
                Err(why) => json_response(
                    StatusCode::OK,
                    json!({ "ok": false, "code": code::ENGINE_ERROR, "error": why }),
                ),
            };
        }
        "/api/settings" => {
            // GET 读、POST 写。写法与 /api/cmd 一致：{"ok":true,"answer":…}。
            if method == Method::GET {
                let ui = read_ui_cfg(&cfg.data_dir);
                return match read_settings(&cfg) {
                    Ok(settings) => json_response(
                        StatusCode::OK,
                        json!({ "ok": true, "answer": {
                            "settings": settings,
                            "info": {
                                "downloads_dir": downloads_now(&cfg),
                                "data_dir": cfg.data_dir.display().to_string(),
                                "version": app_version(),
                                "pid": ipc_pid(&cfg.data_dir),
                                "setup_done": ui.setup_done,
                                "editable": EDITABLE,
                                // 远程访问的实况：开没开、听没听上、地址是什么。
                                "remote": remote_state(),
                                // 当前是谁在操作（取不到就是 null）。本版只回显，不据此拦任何操作。
                                "user": who.to_json(),
                            }
                        }}),
                    ),
                    Err(why) => json_response(
                        StatusCode::OK,
                        json!({ "ok": false, "error": why, "code": code::SETTINGS_UNREADABLE }),
                    ),
                };
            }
            if method != Method::POST {
                return wrong_method("请用 GET 或 POST");
            }
            // 改设置是管理员动作：身份明确是普通用户就挡掉（头缺失照旧放行）。
            if let Some(reject) = admin_only(&who, "改设置", "只有管理员能改设置") {
                return reject;
            }
            let req: Value = match read_json(req).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let patch = req.get("settings").and_then(Value::as_object);

            // 访问密码：只认新值，不接受"改成空"——清空等于自己把门卸了。
            // 改了就作废所有会话，免得别人手里那张旧 Cookie 还能接着用。
            let mut pass_changed = false;
            if let Some(pass) = req.get("remote_pass").and_then(Value::as_str) {
                let pass = pass.trim();
                if pass.chars().count() < PASS_MIN {
                    return json_response(
                        StatusCode::OK,
                        json!({ "ok": false, "code": code::BAD_PASSWORD,
                                "error": format!("密码至少 {PASS_MIN} 位") }),
                    );
                }
                let Some(hashed) = hash_password(pass) else {
                    return json_response(
                        StatusCode::OK,
                        json!({ "ok": false, "code": code::SETTINGS_WRITE, "error": "密码存不下来" }),
                    );
                };
                let mut ui = read_ui_cfg(&cfg.data_dir);
                ui.remote_pass = Some(hashed);
                if let Err(e) = write_ui_cfg(&cfg.data_dir, &ui) {
                    return json_response(
                        StatusCode::OK,
                        json!({ "ok": false, "code": code::SETTINGS_WRITE,
                                "error": format!("写不进密码：{e}") }),
                    );
                }
                clear_sessions();
                pass_changed = true;
            }

            let Some(patch) = patch else {
                if pass_changed {
                    // 只改密码：引擎那边什么都不用动。但监听得重新判一次——
                    // 之前"没密码所以不监听"，现在密码有了，端口就该起来了。
                    remote_apply(&cfg);
                    return json_response(
                        StatusCode::OK,
                        json!({ "ok": true, "answer": { "applied": [], "restart": false } }),
                    );
                }
                return bad("要改什么没说清楚（缺少 settings）".into());
            };

            // 下载目录：给了就先确认"能用"再改，别让引擎下次起不来。
            let downloads = match req.get("downloads_dir").and_then(Value::as_str) {
                Some(raw) => match prepare_downloads_dir(&cfg, raw) {
                    Ok(dir) => Some(dir.display().to_string()),
                    Err((why, kind)) => return json_response(
                        StatusCode::OK,
                        json!({ "ok": false, "error": why, "code": kind }),
                    ),
                },
                None => None,
            };

            // restart 默认是 true：设置不改完重启，引擎不会采用新值。
            let restart = req.get("restart").and_then(Value::as_bool).unwrap_or(true);

            if !restart {
                // 远程开关归桥自己：和 apply_and_restart 一样，先从补丁里摘出来存
                // fnos-ui.json。漏了这步会写进引擎的 downloads.json——接口照样回 ok，
                // 而监听去读桥自己的配置，表现就是「开了不生效」，且没有任何报错。
                let mut engine_patch = patch.clone();
                let mut ui = read_ui_cfg(&cfg.data_dir);
                let mut ui_patch = serde_json::Map::new();
                for key in ["remote_on", "remote_port", "remote_listen"] {
                    let Some(v) = patch.get(key) else { continue };
                    let clean = match clean_setting(key, v) {
                        Ok(c) => c,
                        Err(why) => {
                            return json_response(
                                StatusCode::OK,
                                json!({ "ok": false, "error": why, "code": code::SETTINGS_WRITE }),
                            )
                        }
                    };
                    match key {
                        "remote_on" => ui.remote_on = clean.as_bool().unwrap_or(ui.remote_on),
                        "remote_port" => {
                            ui.remote_port = clean.as_u64().unwrap_or(ui.remote_port as u64) as u16
                        }
                        "remote_listen" => {
                            ui.remote_listen = clean.as_str().unwrap_or("").to_string()
                        }
                        _ => {}
                    }
                    engine_patch.remove(key);
                    ui_patch.insert(key.to_string(), clean);
                }
                if !ui_patch.is_empty() {
                    if let Err(e) = write_ui_cfg(&cfg.data_dir, &ui) {
                        return json_response(
                            StatusCode::OK,
                            json!({ "ok": false, "error": format!("写不进桥设置：{e}"),
                                    "code": code::SETTINGS_WRITE }),
                        );
                    }
                }
                return match patch_settings(&cfg, &engine_patch) {
                    Ok(mut applied) => {
                        if let Some(obj) = applied.as_object_mut() {
                            for (k, v) in ui_patch {
                                obj.insert(k, v);
                            }
                        }
                        // 远程访问跟着设置走：开关、端口改了这里就换监听，不用等引擎。
                        remote_apply(&cfg);
                        json_response(
                            StatusCode::OK,
                            json!({ "ok": true, "answer": { "applied": applied, "restart": false } }),
                        )
                    }
                    Err(why) => json_response(
                        StatusCode::OK,
                        json!({ "ok": false, "error": why, "code": code::SETTINGS_WRITE }),
                    ),
                };
            }
            return match apply_and_restart(&cfg, patch, downloads, None).await {
                Ok(answer) => {
                    remote_apply(&cfg);
                    json_response(StatusCode::OK, json!({ "ok": true, "answer": answer }))
                }
                Err(why) => json_response(
                    StatusCode::OK,
                    json!({ "ok": false, "error": why, "code": code::RESTART_FAILED }),
                ),
            };
        }
        "/api/places" => {
            // 页面能去的地方：现在存哪、应用共享目录、各个存储卷。
            if method != Method::GET {
                return wrong_method("请用 GET");
            }
            return json_response(
                StatusCode::OK,
                json!({ "ok": true, "answer": { "places": places(&cfg) } }),
            );
        }
        "/api/fs" => {
            // GET /api/fs?path=/vol1/… —— 列子目录，给页面上的"选择文件夹"用。
            // 只让在"能用的位置"里面翻：/etc、/proc 这些永远进不去，也不会被列出来。
            if method != Method::GET {
                return wrong_method("请用 GET");
            }
            let raw = query_param(req.uri().query(), "path").unwrap_or_default();
            let start = if raw.trim().is_empty() {
                // 没指定就从第一个位置开始（当前保存位置优先）。
                match places(&cfg)
                    .first()
                    .and_then(|p| p.get("path"))
                    .and_then(Value::as_str)
                {
                    Some(p) => p.to_string(),
                    None => return json_response(
                        StatusCode::OK,
                        json!({ "ok": false, "error": "这台机器上还没有可用的位置", "code": code::FS }),
                    ),
                }
            } else {
                raw
            };
            let resolved = match resolve_dir(&start) {
                Ok(p) => p,
                Err(why) => {
                    return json_response(
                        StatusCode::OK,
                        json!({ "ok": false, "error": why, "code": code::FS }),
                    )
                }
            };
            if !in_place(&cfg, &resolved) {
                return json_response(
                    StatusCode::OK,
                    json!({
                        "ok": false, "code": code::FS_NOT_ALLOWED,
                        "error": "这个位置不是给下载用的：只能在自己的存储卷或应用共享目录里选"
                    }),
                );
            }
            return match list_dirs(&resolved) {
                Ok(v) => json_response(StatusCode::OK, json!({ "ok": true, "answer": v })),
                Err(why) => json_response(
                    StatusCode::OK,
                    json!({ "ok": false, "error": why, "code": code::FS }),
                ),
            };
        }
        "/api/fs/mkdir" => {
            if method != Method::POST {
                return wrong_method("请用 POST");
            }
            // 建目录是管理员动作（同"改设置"）：只会出现在设置流程里。
            if let Some(reject) = admin_only(&who, "新建文件夹", "只有管理员能新建文件夹") {
                return reject;
            }
            let req: Value = match read_json(req).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let parent = req.get("parent").and_then(Value::as_str).unwrap_or("");
            let name = req.get("name").and_then(Value::as_str).unwrap_or("");
            // 只能在能用得到的范围内建：别的地方就算建得出来，也不该由这个页面碰。
            match resolve_dir(parent) {
                Ok(p) if in_place(&cfg, &p) => {}
                Ok(_) => {
                    return json_response(
                        StatusCode::OK,
                        json!({ "ok": false, "code": code::FS_NOT_ALLOWED,
                                "error": "只能在存储卷或应用共享目录里新建文件夹" }),
                    )
                }
                Err(why) => {
                    return json_response(
                        StatusCode::OK,
                        json!({ "ok": false, "error": why, "code": code::MKDIR }),
                    )
                }
            }
            return match make_dir(parent, name) {
                Ok(dir) => json_response(
                    StatusCode::OK,
                    json!({ "ok": true, "answer": { "path": dir.display().to_string() } }),
                ),
                Err(why) => json_response(
                    StatusCode::OK,
                    json!({ "ok": false, "error": why, "code": code::MKDIR }),
                ),
            };
        }
        "/api/fs/check" => {
            // POST /api/fs/check {path} —— 只回答"这个目录能不能往里下载"，不列子目录。
            // 页面在"选择保存位置"落地的那一刻问一次，据此决定是直接收下、
            // 还是弹"这个文件夹没授权，要不要去授权"。
            // 和 /api/cmd 里的校验是同一个函数，不会出现"选的时候说行、加任务时说不行"。
            if method != Method::POST {
                return wrong_method("请用 POST");
            }
            let req: Value = match read_json(req).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let raw = req.get("path").and_then(Value::as_str).unwrap_or("");
            return match check_download_dir(&cfg, raw) {
                Ok(real) => json_response(
                    StatusCode::OK,
                    json!({ "ok": true, "answer": {
                        "path": real.display().to_string(),
                        "writable": true,
                    }}),
                ),
                Err((why, kind)) => json_response(
                    StatusCode::OK,
                    json!({ "ok": false, "error": why, "code": kind }),
                ),
            };
        }
        "/api/setup" => {
            // 第一次打开时的初始化：只需要选一个保存位置（其它项都能用默认值）。
            let ui = read_ui_cfg(&cfg.data_dir);
            if method == Method::GET {
                // 快捷选项就是"能用的位置"里能写的那些，不再把 /bin、/boot 这些摆出来。
                let picks: Vec<Value> = places(&cfg)
                    .into_iter()
                    .filter(|p| p.get("writable").and_then(Value::as_bool).unwrap_or(false))
                    .collect();
                return json_response(
                    StatusCode::OK,
                    json!({ "ok": true, "answer": {
                        "needed": !ui.setup_done,
                        "downloads_dir": downloads_now(&cfg),
                        "data_dir": cfg.data_dir.display().to_string(),
                        "version": app_version(),
                        "suggestions": picks,
                    }}),
                );
            }
            if method != Method::POST {
                return wrong_method("请用 GET 或 POST");
            }
            // 初始化会改保存位置、重启引擎，按管理员动作处理。
            // 文案要说清下一步（换账号），不能只说没权限。
            if let Some(reject) = admin_only(
                &who,
                "初始化设置",
                "初始化需要管理员完成，请先用管理员账号打开",
            ) {
                return reject;
            }
            let req: Value = match read_json(req).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            let raw = match req.get("downloads_dir").and_then(Value::as_str) {
                Some(s) => s,
                None => return bad("还没选保存位置".into()),
            };
            let dir = match prepare_downloads_dir(&cfg, raw) {
                Ok(d) => d.display().to_string(),
                Err((why, kind)) => return json_response(
                    StatusCode::OK,
                    json!({ "ok": false, "error": why, "code": kind }),
                ),
            };
            let patch = req
                .get("settings")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            return match apply_and_restart(&cfg, &patch, Some(dir), Some(true)).await {
                Ok(answer) => {
                    remote_apply(&cfg);
                    json_response(StatusCode::OK, json!({ "ok": true, "answer": answer }))
                }
                Err(why) => json_response(
                    StatusCode::OK,
                    json!({ "ok": false, "error": why, "code": code::SETUP_FAILED }),
                ),
            };
        }
        "/api/cmd" => {
            if method != Method::POST {
                return wrong_method("请用 POST");
            }
            // 这两个头必须在 read_json 之前取：它会把请求整个吃掉，之后就读不到头了。
            let gzip_ok = accepts_gzip(&req);
            let client_ver = req
                .headers()
                .get("x-mdm-list-version")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0);
            let cmd: Value = match read_json(req).await {
                Ok(v) => v,
                Err(resp) => return resp,
            };
            // 命令形状校验：远程端口是旁路，白名单把引擎支持的一切收成三类。
            if let Err(why) = validate_cmd(&cmd) {
                return fail(StatusCode::BAD_REQUEST, code::BAD_CMD, &why);
            }
            // 保存目录属于不可信输入，必须自己验一遍再转给引擎：
            // 以前页面填什么就原样传下去，写路径的事等于交给了调用方。
            // 越界（不在存储卷/共享目录里）和不可写要分开说，前者是"换位置"，后者才提"去授权"。
            if let Some(raw) = cmd.get("dir").and_then(Value::as_str).map(str::trim) {
                if !raw.is_empty() {
                    if let Err((why, kind)) = check_download_dir(&cfg, raw) {
                        return json_response(
                            StatusCode::OK,
                            json!({ "ok": false, "error": why, "code": kind }),
                        );
                    }
                }
            }
            // 删除/移除是管理员动作：身份明确是普通用户就挡掉，头缺失照旧放行。
            // 日志区分 delete/remove，回页面统一说「删除任务」。
            let acting = cmd.get("action").and_then(Value::as_str).unwrap_or("");
            if acting == "delete" || acting == "remove" {
                let what = if acting == "delete" { "删除任务" } else { "移除任务" };
                if let Some(reject) = admin_only(&who, what, "只有管理员能删除任务") {
                    return reject;
                }
            }

            // "解析中"的磁力行不在引擎里，id 是负数：删它们就是把这笔记账撤掉，
            // 不能直接扔给引擎（它会回"没有这个任务"，看起来像失败了）。
            let mut mine: Vec<i64> = Vec::new();
            let mut for_engine = cmd.clone();
            let action = cmd.get("action").and_then(Value::as_str).unwrap_or("");
            if action == "delete" || action == "remove" {
                let ids: Vec<i64> = cmd
                    .get("ids")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_i64).collect())
                    .unwrap_or_default();
                if ids.iter().any(|i| *i < 0) {
                    let neg: Vec<i64> = ids.iter().copied().filter(|i| *i < 0).collect();
                    mine = pending_take_ids(&neg);
                    let pos: Vec<i64> = ids.iter().copied().filter(|i| *i > 0).collect();
                    if pos.is_empty() {
                        return json_response(
                            StatusCode::OK,
                            json!({ "ok": true, "answer": { "done": mine, "skipped": [] } }),
                        );
                    }
                    for_engine["ids"] = json!(pos);
                }
            }
            // 列表是最热的命令：页面每秒问一次，报文能达到几百 KB。
            // 这里给它一条不经解析的直路——引擎回什么就原样转什么。
            // 「待解析磁力」或「放弃清单」非空时不能走这条，那两个要对账。
            if for_engine.get("query").and_then(Value::as_str) == Some("list")
                && for_engine.get("action").is_none()
                && list_passthrough_ok()
            {
                return match ask_list_bytes(&cfg.data_dir, &for_engine).await {
                    Ok(raw) if raw.first() == Some(&b'{') => {
                        list_response(raw, client_ver, gzip_ok)
                    }
                    // 引擎偶尔回一行纯文本（`busy` 之类），如实报成链路故障，
                    // 别把它当 JSON 往下拼——拼出来是坏格式，页面只会说「解析失败」。
                    Ok(raw) => {
                        let text = String::from_utf8_lossy(&raw);
                        engine_down(match text.as_ref() {
                            "busy" => "引擎正忙，请稍后再试".to_string(),
                            "timeout" => "引擎没来得及处理".to_string(),
                            other => format!("引擎应答异常：{other}"),
                        })
                    }
                    Err(Failed::Down(why)) | Err(Failed::Refused(why)) => engine_down(why),
                };
            }

            return match exec_engine_cmd(&cfg, &for_engine).await {
                Ok(mut answer) => {
                    // 删掉的"解析中"行也要算进 done，否则页面会说"一项都没删成"。
                    if !mine.is_empty() {
                        if let Some(obj) = answer.as_object_mut() {
                            let mut done = obj
                                .get("done")
                                .and_then(Value::as_array)
                                .cloned()
                                .unwrap_or_default();
                            for id in &mine {
                                done.push(json!(id));
                            }
                            obj.insert("done".into(), json!(done));
                        }
                    }
                    json_response(StatusCode::OK, json!({ "ok": true, "answer": answer }))
                }
                Err(CmdErr::Engine { msg, code }) => json_response(
                    StatusCode::OK,
                    json!({ "ok": false, "error": msg, "code": code }),
                ),
                Err(CmdErr::Down(why)) => engine_down(why),
            };
        }
        _ => {}
    }

    // 接口路径写错了要如实回 404：别让它掉进单页回退，给前端一份 index.html 加 200，
    // 那样日志里什么都看不出来，排查会绕很远（`/api/list` 这类老注释就踩过）。
    if path.starts_with("/api/") {
        return not_found("没有这个接口");
    }

    // 其余都是静态文件。
    serve_static(&cfg.web_root, &path, &method).await
}

/// 去掉网关前缀；不在前缀下就返回 None。
fn strip_prefix(path: &str, prefix: &str) -> Option<String> {
    if prefix.is_empty() {
        return Some(path.to_string());
    }
    if path == prefix {
        return Some("/".to_string());
    }
    path.strip_prefix(prefix)
        .filter(|rest| rest.starts_with('/'))
        .map(str::to_string)
}

/// 兜底判断：这是不是"本应用自己的"路径（网关若把前缀自己剥掉了，长这样）。
/// 只认页面/资源/接口这三类，别的照旧 404，不越界。
fn looks_like_ours(path: &str) -> bool {
    path == "/"
        || path == "/index.html"
        || path.starts_with("/assets/")
        || path.starts_with("/api/")
        || path.starts_with("/favicon")
}

/// 统一的失败响应：405/404 过去走纯文本，前端只能报「请求失败（HTTP 405）」，
/// 拿不到任何可判别的信息。现在一律回 JSON；`text()` 只留给静态文件的兜底。
fn fail(status: StatusCode, code: &str, msg: &str) -> Response<Full<Bytes>> {
    json_response(status, json!({ "ok": false, "error": msg, "code": code }))
}

fn engine_down(why: String) -> Response<Full<Bytes>> {
    fail(StatusCode::SERVICE_UNAVAILABLE, code::ENGINE_DOWN, &why)
}

fn bad(why: String) -> Response<Full<Bytes>> {
    fail(StatusCode::BAD_REQUEST, code::BAD_REQUEST, &why)
}

fn too_large() -> Response<Full<Bytes>> {
    fail(StatusCode::PAYLOAD_TOO_LARGE, code::TOO_LARGE, "请求体太大（上限 64 KB）")
}

fn forbidden(why: String) -> Response<Full<Bytes>> {
    fail(StatusCode::FORBIDDEN, code::FORBIDDEN_ORIGIN, &why)
}

fn not_found(why: &str) -> Response<Full<Bytes>> {
    fail(StatusCode::NOT_FOUND, code::NOT_FOUND, why)
}

fn wrong_method(why: &str) -> Response<Full<Bytes>> {
    fail(StatusCode::METHOD_NOT_ALLOWED, code::METHOD, why)
}

fn text(status: StatusCode, body: &str) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header("content-type", "text/plain; charset=utf-8")
        .body(Full::new(Bytes::from(body.to_string())))
        .unwrap_or_else(|_| Response::new(Full::new(Bytes::new())))
}

fn json_response(status: StatusCode, body: Value) -> Response<Full<Bytes>> {
    let bytes = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header("content-type", "application/json; charset=utf-8")
        .header("cache-control", "no-store")
        .body(Full::new(Bytes::from(bytes)))
        .unwrap_or_else(|_| Response::new(Full::new(Bytes::new())))
}

/// 给应答挂一条 Set-Cookie。token 是自己生成的 hex，不含分隔符，拼进去是安全的。
fn with_set_cookie(mut resp: Response<Full<Bytes>>, cookie: &str) -> Response<Full<Bytes>> {
    if let Ok(v) = hyper::header::HeaderValue::from_str(cookie) {
        resp.headers_mut().insert("set-cookie", v);
    }
    resp
}

/// 把相对路径落到真实文件上，且必须还在 `root` 里面。
///
/// 只做字面 `..` 判断是不够的：页面目录里若有一个指到 `/etc` 的符号链接，
/// `web/licenses/passwd` 字面上完全干净，照样能读到系统文件。所以这里做两件事——
/// 先挡掉明显不合法的段（省一次系统调用），再 canonicalize 后按分段比对前缀。
/// 比较用 `Path::starts_with`（组件级），`/web` 与 `/web-evil` 不会误判成包含关系。
fn within(root: &Path, rel: &str) -> Option<PathBuf> {
    let real = root.join(rel).canonicalize().ok()?;
    if real.starts_with(root) { Some(real) } else { None }
}

/// 发一个静态文件；找不到又像页面路径时回 index.html（前端是单页应用）。
async fn serve_static(root: &Path, path: &str, method: &Method) -> Response<Full<Bytes>> {
    if *method != Method::GET && *method != Method::HEAD {
        return text(StatusCode::METHOD_NOT_ALLOWED, "不支持这个方法");
    }

    let rel = path.trim_start_matches('/');
    let wanted = if rel.is_empty() { "index.html" } else { rel };

    // 目录穿越一律挡掉。这一步是字面判断，够快；真正的兜底在 `within` 里。
    if wanted.split('/').any(|seg| {
        seg == ".." || seg == "." || seg.starts_with('~') || seg.contains('\\') || seg.contains('\0')
    }) {
        return text(StatusCode::NOT_FOUND, "没有这个文件");
    }

    // 先按原路径找。`within` 只放行落在页面目录里面的真实文件，
    // 符号链接指到外面也会被它挡回来。
    let mut hit = match within(root, wanted) {
        Some(f) => tokio::fs::read(&f).await.ok().map(|b| (f, b)),
        None => None,
    };

    // 带扩展名却不存在：直接 404；不带扩展名：当成前端路由，回 index.html。
    if hit.is_none() && !wanted.rsplit('/').next().unwrap_or("").contains('.') {
        hit = match within(root, "index.html") {
            Some(f) => tokio::fs::read(&f).await.ok().map(|b| (f, b)),
            None => None,
        };
    }

    let Some((file, bytes)) = hit else {
        return text(StatusCode::NOT_FOUND, "没有这个文件");
    };

    let name = file.file_name().and_then(|n| n.to_str()).unwrap_or("");
    // 带指纹的资源可以长缓存；index.html 绝不能缓存，否则更新后还看老页面。
    let cache = if name == "index.html" {
        "no-store"
    } else if wanted.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header("content-type", content_type(name))
        .header("cache-control", cache)
        .header("x-content-type-options", "nosniff");

    if *method == Method::HEAD {
        builder = builder.header("content-length", bytes.len());
        return builder
            .body(Full::new(Bytes::new()))
            .unwrap_or_else(|_| Response::new(Full::new(Bytes::new())));
    }

    builder
        .body(Full::new(Bytes::from(bytes)))
        .unwrap_or_else(|_| Response::new(Full::new(Bytes::new())))
}

fn content_type(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "map" => "application/json; charset=utf-8",
        // 许可证目录里有 ATTRIBUTION.md：给个正经类型，用户在浏览器里点开是看文本，
        // 不是下载一个文件（配 nosniff 时 octet-stream 会变成下载）。
        "md" => "text/markdown; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

// ---------------------------------------------------------------- 监听

/// 生产用：监听网关要求的 Unix 套接字。
async fn serve_socket(cfg: Config) -> Result<(), String> {
    // 这扇门是网关转进来的：Origin/Host 比对在这一侧会误伤（网关改写 Host）。
    // `trusted` 是显式传给每个请求的，不再靠共享的 Config 里某个布尔值——
    // 那个值会被 `remote_apply` 一起复制，结果远程端口也跟着"受信任"了。
    let cfg = Arc::new(cfg);

    // 上次异常退出可能留下死套接字，先清掉。
    match std::fs::remove_file(&cfg.socket) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("清不掉旧套接字 {}：{e}", cfg.socket.display())),
    }

    let listener = UnixListener::bind(&cfg.socket)
        .map_err(|e| format!("绑不上 {}：{e}", cfg.socket.display()))?;
    // 网关可能以另一个用户身份连进来，套接字要对所有人可写。
    std::fs::set_permissions(&cfg.socket, std::fs::Permissions::from_mode(0o666))
        .map_err(|e| format!("改不了套接字权限：{e}"))?;

    log(&format!(
        "监听 {}（前缀 {}，页面 {}）",
        cfg.socket.display(),
        cfg.prefix,
        cfg.web_dir.display()
    ));
    // 远程访问按设置开起来（默认关着，用户在设置里打开才听）。
    remote_apply(&cfg);

    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else { continue };
                let cfg = cfg.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let service = service_fn(move |req: Request<Incoming>| {
                        let cfg = cfg.clone();
                        async move { Ok::<_, Infallible>(handle(req, cfg, true).await) }
                    });
                    let _ = hyper_util::server::conn::auto::Builder::new(TokioExecutor::new())
                        .serve_connection(io, service)
                        .await;
                });
            }
            _ = shutdown() => {
                log("收到停止信号，退出");
                break;
            }
        }
    }

    let _ = std::fs::remove_file(&cfg.socket);
    Ok(())
}

/// 本机调试用：监听一个 TCP 端口。
async fn serve_tcp(cfg: Config, port: u16) -> Result<(), String> {
    // 自己听的端口一律按"不信任"处理，跟远程端口一个待遇。
    let cfg = Arc::new(cfg);
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("绑不上 127.0.0.1:{port}：{e}"))?;
    log(&format!("监听 127.0.0.1:{port}（调试模式）"));
    // 调试模式本来就不起远程端口，但设置页里那个开关照样会写进配置。不在这里
    // 也调一次的话，在调试模式下点开"远程访问"会静默不生效，看着像坏了——
    // 而这正是线上那个 bug 的样子（remote_on 从来没被打开过）。
    remote_apply(&cfg);

    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else { continue };
                let cfg = cfg.clone();
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let service = service_fn(move |req: Request<Incoming>| {
                        let cfg = cfg.clone();
                        async move { Ok::<_, Infallible>(handle(req, cfg, false).await) }
                    });
                    let _ = hyper_util::server::conn::auto::Builder::new(TokioExecutor::new())
                        .serve_connection(io, service)
                        .await;
                });
            }
            _ = shutdown() => {
                log("收到停止信号，退出");
                break;
            }
        }
    }
    Ok(())
}

/// 等 SIGTERM / SIGINT（飞牛的停止脚本发 SIGTERM）。
async fn shutdown() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = match signal(SignalKind::terminate()) {
        Ok(s) => s,
        Err(_) => {
            let _ = tokio::signal::ctrl_c().await;
            return;
        }
    };
    tokio::select! {
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}

fn log(msg: &str) {
    // 只往标准输出写，日志由启动脚本重定向到自己的文件，不插入引擎的日志。
    println!("[bridge] {msg}");
}

// ---------------------------------------------------------------- 日志轮转
//
// 三个日志（info.log 由启动脚本写、app.log 是引擎的输出、bridge.log 是本进程的输出）
// 全是追加写、没有上限。NAS 7×24 跑，长期累积会把 var 分区塞满；
// 塞满之后 `.part` 文件写不进去，下载会成批失败，而报错里根本看不出是这个原因。
//
// 为什么是「复制一份再清空」而不是「改名」：
// 写端攥着文件描述符，改名只会让它继续往旧 inode 里写，新建的同名文件永远收不到内容，
// 看起来就像日志停了。这三个文件都是以 O_APPEND 打开的，清空之后下一次写自动落到
// 文件开头，不会留空洞——这正是能安全原地清空的前提。
const LOG_MAX: u64 = 5 * 1024 * 1024;
const LOG_KEEP: u32 = 2;
/// 每 6 小时看一次。日志涨得再快，6 小时的量也远到不了把盘塞满的程度。
const LOG_CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);

/// `app.log` → `app.log.1`。追加数字而不是插在扩展名前，`ls` 里排在一起好认。
fn log_backup(path: &Path, n: u32) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(format!(".{n}"));
    PathBuf::from(name)
}

fn rotate_one(path: &Path) {
    let size = match std::fs::metadata(path) {
        Ok(m) if m.is_file() => m.len(),
        _ => return,
    };
    if size <= LOG_MAX {
        return;
    }

    // 最老的一份丢掉，其余依次后退一位。
    let _ = std::fs::remove_file(log_backup(path, LOG_KEEP));
    for i in (1..LOG_KEEP).rev() {
        let from = log_backup(path, i);
        if from.exists() {
            let _ = std::fs::rename(&from, log_backup(path, i + 1));
        }
    }
    if std::fs::copy(path, log_backup(path, 1)).is_err() {
        // 备份没做成就不动原文件：宁可继续涨，也不能把唯一一份日志弄丢。
        return;
    }
    // 只截断、不删文件：删掉之后写端手里那个描述符还在，
    // 会写进一个已经没有名字的 inode，日志就彻底找不回来了。
    if let Ok(f) = std::fs::OpenOptions::new().write(true).open(path) {
        let _ = f.set_len(0);
    }
}

async fn rotate_logs_forever(pkg_var: PathBuf) {
    let targets = ["info.log", "app.log", "bridge.log"];
    loop {
        for name in targets {
            rotate_one(&pkg_var.join(name));
        }
        tokio::time::sleep(LOG_CHECK_EVERY).await;
    }
}
