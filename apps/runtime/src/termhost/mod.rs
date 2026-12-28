use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Grace window after WS accept for a client `sub` before falling back to full
/// legacy attach replay. Local clients send `sub` on open well within this.
const WS_SUB_GRACE: Duration = Duration::from_millis(100);

use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::Message;

use crate::pty::{EventSink, PtySupervisor, ReplaySnapshot};
mod health;
pub use health::{BuildStamp, BUILD_STAMP, health_body, SingleInstanceDecision, single_instance_decision};
use health::{locked_daemon_pid_in, existing_health_from_discovery};
mod admission;
pub use admission::{MAX_SUB_IDS, MAX_SESSION_ID_LEN, MAX_CONTROL_METADATA_LEN, ParsedClientMessage, parse_client_ws_text};
mod http;
use http::{Answer, HttpService};
mod replay;
pub use replay::{build_full_legacy_snapshot};
use replay::{scoped_replay_frames, recover_skipped_output, write_term_frames, remember_sent_exit, live_frames, live_step, LiveStep, MAX_BATCH_FRAMES, LIVE_HOLD};
mod flow;
pub use flow::{DrainDecision, ClientSubscription, DrainStateMachine};
use flow::{FrameOrder};
mod frames;
pub use frames::{TermFrame, process_boot_id, format_generation, format_subscription, WebSocketSink};

/// Loopback only, like the WebSocket listener. Remote browsers (tailnet) reach the cockpit through
/// the Bridge on 8740, which calls this daemon on `127.0.0.1:8750`; nothing needs a wider bind.
const HOST: &str = "127.0.0.1";
/// Discovery file points local clients at the same loopback address the listener binds.
const DISCOVERY_HOST: &str = HOST;
const PORT_RANGE: std::ops::RangeInclusive<u16> = 8750..=8750;
const DISCOVERY_FILE: &str = "fleet-bus.json";
const LOCK_FILE: &str = "termhost.lock";
const LOG_FILE: &str = "termhost.log";
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StderrHandleState {
    Redirected,
    Console,
    Missing,
    Unknown,
}

fn should_attach_self_log(state: StderrHandleState) -> bool {
    state != StderrHandleState::Redirected
}

fn format_boot_banner(pid: u32, self_logged: bool, version: &str) -> String {
    format!("[termhost] boot pid={pid} self_logged={self_logged} version={version}")
}

#[cfg(windows)]
fn attach_own_log_if_orphaned() -> Result<bool, String> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    type Handle = *mut c_void;

    const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
    const STD_ERROR_HANDLE: u32 = -12i32 as u32;
    const FILE_APPEND_DATA: u32 = 0x0000_0004;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const FILE_SHARE_DELETE: u32 = 0x0000_0004;
    const OPEN_ALWAYS: u32 = 4;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
    const FILE_TYPE_UNKNOWN: u32 = 0x0000;
    const FILE_TYPE_DISK: u32 = 0x0001;
    const FILE_TYPE_CHAR: u32 = 0x0002;
    const FILE_TYPE_PIPE: u32 = 0x0003;
    const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;

    #[link(name = "Kernel32")]
    unsafe extern "system" {
        fn GetStdHandle(kind: u32) -> Handle;
        fn GetFileType(file: Handle) -> u32;
        fn SetStdHandle(kind: u32, handle: Handle) -> i32;
        fn CreateFileW(
            file_name: *const u16,
            desired_access: u32,
            share_mode: u32,
            security_attributes: *mut c_void,
            creation_disposition: u32,
            flags_and_attributes: u32,
            template_file: Handle,
        ) -> Handle;
    }

    let stderr = unsafe { GetStdHandle(STD_ERROR_HANDLE) };
    let state = if stderr.is_null() || stderr == INVALID_HANDLE_VALUE {
        StderrHandleState::Missing
    } else {
        match unsafe { GetFileType(stderr) } {
            FILE_TYPE_DISK | FILE_TYPE_PIPE => StderrHandleState::Redirected,
            FILE_TYPE_CHAR => StderrHandleState::Console,
            FILE_TYPE_UNKNOWN => StderrHandleState::Unknown,
            _ => StderrHandleState::Unknown,
        }
    };

    if !should_attach_self_log(state) {
        return Ok(false);
    }

    let data_dir = default_data_dir();
    std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
    let log_path = data_dir.join(LOG_FILE);
    let log_path_wide: Vec<u16> = log_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let log_handle = unsafe {
        CreateFileW(
            log_path_wide.as_ptr(),
            FILE_APPEND_DATA,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null_mut(),
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        )
    };
    if log_handle.is_null() || log_handle == INVALID_HANDLE_VALUE {
        return Err(format!(
            "open termhost log: {}",
            std::io::Error::last_os_error()
        ));
    }

    if unsafe { SetStdHandle(STD_OUTPUT_HANDLE, log_handle) } == 0 {
        return Err(format!(
            "attach termhost stdout log: {}",
            std::io::Error::last_os_error()
        ));
    }
    if unsafe { SetStdHandle(STD_ERROR_HANDLE, log_handle) } == 0 {
        return Err(format!(
            "attach termhost stderr log: {}",
            std::io::Error::last_os_error()
        ));
    }

    // The standard-handle table owns this handle for the remainder of the daemon process.
    Ok(true)
}

#[cfg(not(windows))]
fn attach_own_log_if_orphaned() -> Result<bool, String> {
    Ok(false)
}

/// Keep the log out of every process this Runtime starts. The launcher's
/// redirect opens the log so that nobody else can write to it and hands it over
/// as an inheritable handle. A child that outlives the Runtime (a desktop app
/// opened from the cockpit) then holds the log, and the next Runtime cannot
/// start because its launcher cannot open the log.
#[cfg(windows)]
fn keep_log_out_of_children() {
    use std::ffi::c_void;

    const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
    const STD_ERROR_HANDLE: u32 = -12i32 as u32;
    const HANDLE_FLAG_INHERIT: u32 = 0x0000_0001;

    #[link(name = "Kernel32")]
    unsafe extern "system" {
        fn GetStdHandle(kind: u32) -> *mut c_void;
        fn SetHandleInformation(object: *mut c_void, mask: u32, flags: u32) -> i32;
    }

    for kind in [STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // A missing or invalid handle is refused by the call; nothing to keep out then.
        unsafe { SetHandleInformation(GetStdHandle(kind), HANDLE_FLAG_INHERIT, 0) };
    }
}

#[cfg(not(windows))]
fn keep_log_out_of_children() {}

pub fn run_blocking() -> Result<(), String> {
    let self_logged = attach_own_log_if_orphaned()?;
    keep_log_out_of_children();
    eprintln!(
        "{}",
        format_boot_banner(std::process::id(), self_logged, env!("CARGO_PKG_VERSION"))
    );

    let data_dir = default_data_dir();
    std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
    let token = crate::fleet_bus::ensure_daemon_token(&token_data_dir())
        .map_err(|e| format!("daemon token: {e}"))?;

    // Single instance. A lock file naming a running Runtime refuses this start at
    // once. Otherwise binding the ports decides: only one process can hold them.
    // The address a previous Runtime left behind is asked for its health only after
    // a bind has failed, to name who holds the port. Asking first cost every restart
    // a full connect timeout, because nothing answers at a dead Runtime's address.
    const ALREADY_RUNNING: &str = "a healthy meridian-runtime instance is already running";
    if locked_daemon_pid_in(&data_dir).is_some_and(|pid| pid != std::process::id()) {
        return Err(ALREADY_RUNNING.to_string());
    }
    let port_held = |bind_error: String| {
        match single_instance_decision(existing_health_from_discovery(&data_dir).as_deref()) {
            SingleInstanceDecision::RefuseHealthyExisting => ALREADY_RUNNING.to_string(),
            SingleInstanceDecision::Start => bind_error,
        }
    };

    let drain = DrainStateMachine::detached();
    let ws_sink = Arc::new(WebSocketSink::new(drain));
    let sup = PtySupervisor::with_event_sink(ws_sink.clone());

    let runtime = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;

    // Meridian owns a fixed, independent WebSocket port.
    let ws_listener = runtime
        .block_on(async { TcpListener::bind("127.0.0.1:8850").await })
        .map_err(|e| port_held(format!("ws bind failed: {e}")))?;

    let ws_addr = ws_listener
        .local_addr()
        .map_err(|e| e.to_string())?
        .to_string();

    runtime.spawn(serve_ws(
        ws_listener,
        ws_sink.clone(),
        sup.clone(),
        token.clone(),
    ));

    let (port, listener) = runtime.block_on(bind_first_available()).map_err(port_held)?;
    write_lock_file(&data_dir)?;
    write_discovery(&data_dir, port, &ws_addr)?;
    eprintln!("[termhost] http listening on {HOST}:{port}");
    runtime.block_on(http::serve(listener, Arc::new(http_service(port, token, ws_addr, sup, ws_sink))));
    Ok(())
}

/// The routes behind the HTTP server.
fn http_service(port: u16, token: String, ws_addr: String, sup: PtySupervisor, ws_sink: Arc<WebSocketSink>) -> HttpService {
    let sessions = sup.clone();
    HttpService {
        port,
        token,
        health: Box::new(move || {
            serde_json::to_string(&health_body(env!("CARGO_PKG_VERSION"), &ws_addr))
                .unwrap_or_else(|_| r#"{"service":"meridian-runtime"}"#.to_string())
        }),
        route: Box::new(move |method, url, body| {
            let (status, body, effect) = crate::fleet_bus::route(method, url, body, &sup);
            if let crate::fleet_bus::Effect::Emit { event, payload } = &effect {
                let payload = serde_json::to_string(payload).unwrap_or_else(|_| "null".to_string());
                ws_sink.broadcast_event(event, payload);
            }
            Answer { status, body, shutdown: matches!(effect, crate::fleet_bus::Effect::Shutdown) }
        }),
        on_shutdown: Box::new(move || {
            sessions.close_all_sessions();
            std::process::exit(0);
        }),
    }
}

async fn serve_ws(
    listener: TcpListener,
    sink: Arc<WebSocketSink>,
    sup: PtySupervisor,
    token: String,
) {
    eprintln!("[termhost] ws listening on {:?}", listener.local_addr());
    loop {
        let (stream, peer_addr) = match listener.accept().await {
            Ok(pair) => pair,
            Err(err) => {
                eprintln!("[termhost] ws accept failed: {err}");
                break;
            }
        };
        // Output frames and the acks that pace them are small and frequent.
        // Left to Nagle, a windowed stream stalls on each one.
        let _ = stream.set_nodelay(true);
        let peer_loopback = peer_addr.ip().is_loopback();
        let sink = sink.clone();
        let sup = sup.clone();
        let token = token.clone();
        tokio::spawn(async move {
            let mut expects_sub = false;
            // The upgrade callback's error type is tungstenite's `ErrorResponse`
            // (an http::Response), fixed by its Callback contract.
            #[allow(clippy::result_large_err)]
            let ws = match tokio_tungstenite::accept_hdr_async(
                stream,
                |req: &tokio_tungstenite::tungstenite::http::Request<()>, response| {
                    let uri = req.uri();
                    let query = uri.query();
                    expects_sub = query.is_some_and(|q| q.split('&').any(|pair| pair == "scoped=1"));
                    let origin = req
                        .headers()
                        .get("Origin")
                        .map(|value| value.to_str().unwrap_or(""));
                    let auth_header = req
                        .headers()
                        .get("Authorization")
                        .and_then(|v| v.to_str().ok());
                    match crate::fleet_bus::authorize_ws_upgrade(
                        peer_loopback,
                        origin,
                        query,
                        auth_header,
                        &token,
                    ) {
                        crate::fleet_bus::WsUpgradeAuthorization::Allowed => Ok(response),
                        crate::fleet_bus::WsUpgradeAuthorization::ForbiddenOrigin => {
                            Err(tokio_tungstenite::tungstenite::http::Response::builder()
                                .status(403)
                                .body(Some("Forbidden".to_string()))
                                .unwrap_or_default())
                        }
                        crate::fleet_bus::WsUpgradeAuthorization::Unauthorized => {
                            Err(tokio_tungstenite::tungstenite::http::Response::builder()
                                .status(401)
                                .body(Some("Unauthorized".to_string()))
                                .unwrap_or_default())
                        }
                    }
                },
            )
            .await
            {
                Ok(ws) => ws,
                Err(_) => {
                    eprintln!("[termhost] ws handshake rejected");
                    return;
                }
            };
            let (mut write, mut read) = ws.split();
            let mut rx = sink.subscribe();
            let conn_id = sink.register_connection();
            let mut client_sub = ClientSubscription::new_with_conn_id(conn_id);
            let grace = tokio::time::sleep(WS_SUB_GRACE);
            tokio::pin!(grace);
            let mut grace_armed = true;
            let mut pending_grace_frames: Vec<TermFrame> = Vec::new();
            const MAX_GRACE_FRAMES: usize = 256;
            // Live frames waiting to be joined and sent (see LIVE_HOLD).
            let mut held: Vec<TermFrame> = Vec::new();
            let mut last_send = tokio::time::Instant::now();
            let hold = tokio::time::sleep(LIVE_HOLD);
            tokio::pin!(hold);
            let mut hold_armed = false;

            loop {
                tokio::select! {
                    // A scoped client sends sub on open, but a round trip can exceed the
                    // legacy grace. Keep the bounded pre-sub buffer until its selection arrives.
                    _ = &mut grace, if grace_armed && !expects_sub => {
                        grace_armed = false;
                        if client_sub.is_legacy() {
                            sink.set_connection_legacy(conn_id);
                            let frames = build_full_legacy_snapshot(&sup);
                            let mut drained_ids = Vec::new();
                            let mut dead = false;
                            for frame in frames {
                                if frame.kind == "data" {
                                    drained_ids.push(frame.id.clone());
                                    client_sub.mark_replayed(&frame);
                                }
                                if !remember_sent_exit(&mut client_sub, &frame) {
                                    continue;
                                }
                                if let Ok(text) = serde_json::to_string(&frame) {
                                    if write.send(Message::Text(text.into())).await.is_err() {
                                        dead = true;
                                        break;
                                    }
                                }
                            }
                            client_sub.mark_drained(drained_ids);
                            if dead {
                                break;
                            }
                            for frame in pending_grace_frames.drain(..) {
                                let outbound_frames = match client_sub.order_frame(&frame) {
                                    FrameOrder::Drop => Vec::new(),
                                    FrameOrder::Forward(frame) => vec![frame],
                                    FrameOrder::Gap { id, .. } => {
                                        recover_skipped_output(&sup, &mut client_sub, &id)
                                    }
                                };
                                if write_term_frames(&mut write, &outbound_frames).await {
                                    dead = true;
                                    break;
                                }
                            }
                            if dead {
                                break;
                            }
                        }
                    }
                    incoming = read.next() => {
                        match incoming {
                            Some(Ok(Message::Text(text))) => {
                                match parse_client_ws_text(&text) {
                                    ParsedClientMessage::Sub { ids, flow_version } => {
                                        // A new subscription replays sessions from the ring.
                                        // Held frames are older than what follows: they go out first, in the
                                        // order they were read, so a replay never lands before them.
                                        if !held.is_empty() {
                                            hold_armed = false;
                                            let frames = live_frames(&sup, &mut client_sub, std::mem::take(&mut held), false);
                                            last_send = tokio::time::Instant::now();
                                            if write_term_frames(&mut write, &frames).await {
                                                break;
                                            }
                                        }
                                        grace_armed = false;
                                        sink.set_connection_scoped(conn_id, &ids, flow_version);
                                        client_sub.set_flow_version(flow_version);
                                        let need = client_sub.apply_sub(ids);
                                        let mut sent = Vec::new();
                                        let mut dead = false;
                                        for id in &need {
                                            for mut frame in scoped_replay_frames(&sup, id) {
                                                if client_sub.flow_version() == Some(1) {
                                                    frame.flow_version = Some(1);
                                                    if let Some(sub_epoch) = client_sub.session_subscription_epoch(id) {
                                                        frame.subscription = Some(sub_epoch.to_string());
                                                    }
                                                } else {
                                                    frame.generation = None;
                                                }
                                                if frame.kind == "data" {
                                                    client_sub.mark_replayed(&frame);
                                                }
                                                if !remember_sent_exit(&mut client_sub, &frame) {
                                                    continue;
                                                }
                                                if let Ok(text) = serde_json::to_string(&frame) {
                                                    if write.send(Message::Text(text.into())).await.is_err() {
                                                        dead = true;
                                                        break;
                                                    }
                                                }
                                            }
                                            if dead {
                                                break;
                                            }
                                            sent.push(id.clone());
                                        }
                                        client_sub.mark_drained(sent);
                                        if dead {
                                            break;
                                        }
                                        for frame in pending_grace_frames.drain(..) {
                                            let outbound_frames = match client_sub.order_frame(&frame) {
                                                FrameOrder::Drop => Vec::new(),
                                                FrameOrder::Forward(frame) => vec![frame],
                                                FrameOrder::Gap { id, .. } => {
                                                    recover_skipped_output(&sup, &mut client_sub, &id)
                                                }
                                            };
                                            if write_term_frames(&mut write, &outbound_frames).await {
                                                dead = true;
                                                break;
                                            }
                                        }
                                        if dead {
                                            break;
                                        }
                                    }
                                    ParsedClientMessage::Ack {
                                        id,
                                        end,
                                        flow_version,
                                        generation,
                                        subscription,
                                    } => {
                                        if client_sub.flow_version() == Some(1) {
                                            if sup.is_current_generation(&id, generation.as_deref())
                                                && client_sub.validate_and_advance_ack(
                                                    &id,
                                                    end,
                                                    flow_version,
                                                    generation.as_deref(),
                                                    subscription.as_deref(),
                                                )
                                            {
                                                sup.ack_modern(&id, generation.as_deref(), end.unwrap_or(0));
                                            }
                                        } else if flow_version.is_none() {
                                            if grace_armed {
                                                grace_armed = false;
                                                sink.set_connection_legacy(conn_id);
                                                let frames = build_full_legacy_snapshot(&sup);
                                                let mut drained_ids = Vec::new();
                                                let mut dead = false;
                                                for frame in frames {
                                                    if frame.kind == "data" {
                                                        drained_ids.push(frame.id.clone());
                                                        client_sub.mark_replayed(&frame);
                                                    }
                                                    if !remember_sent_exit(&mut client_sub, &frame) {
                                                        continue;
                                                    }
                                                    if let Ok(text) = serde_json::to_string(&frame) {
                                                        if write.send(Message::Text(text.into())).await.is_err() {
                                                            dead = true;
                                                            break;
                                                        }
                                                    }
                                                }
                                                client_sub.mark_drained(drained_ids);
                                                if dead {
                                                    break;
                                                }
                                                for frame in pending_grace_frames.drain(..) {
                                                    let outbound_frames = match client_sub.order_frame(&frame) {
                                                        FrameOrder::Drop => Vec::new(),
                                                        FrameOrder::Forward(frame) => vec![frame],
                                                        FrameOrder::Gap { id, .. } => {
                                                            recover_skipped_output(&sup, &mut client_sub, &id)
                                                        }
                                                    };
                                                    if write_term_frames(&mut write, &outbound_frames).await {
                                                        dead = true;
                                                        break;
                                                    }
                                                }
                                                if dead {
                                                    break;
                                                }
                                            }
                                            if client_sub.flow_version() != Some(1) && client_sub.includes_session(&id) && !sink.has_modern_subscribers_for(&id) {
                                                sup.ack(&id);
                                            }
                                        }
                                    }
                                    ParsedClientMessage::Resync { id } => {
                                        if client_sub.includes_session(&id) {
                                            // A resync replays this session from the ring.
                                            // Held frames are older than what follows: they go out first, in the
                                            // order they were read, so a replay never lands before them.
                                            if !held.is_empty() {
                                                hold_armed = false;
                                                let frames = live_frames(&sup, &mut client_sub, std::mem::take(&mut held), false);
                                                last_send = tokio::time::Instant::now();
                                                if write_term_frames(&mut write, &frames).await {
                                                    break;
                                                }
                                            }
                                            let recovered = recover_skipped_output(&sup, &mut client_sub, &id);
                                            if write_term_frames(&mut write, &recovered).await {
                                                break;
                                            }
                                        }
                                    }
                                    ParsedClientMessage::Unsub { id } => {
                                        client_sub.forget(&id);
                                        sink.remove_connection_sub(conn_id, &id);
                                    }
                                    ParsedClientMessage::Ignore => {
                                        // Unknown/legacy kinds: keep socket open.
                                    }
                                }
                            }
                            Some(Ok(Message::Close(_))) | None => break,
                            Some(Ok(_)) => {}
                            Some(Err(err)) => {
                                eprintln!("[termhost] ws read failed: {err}");
                                break;
                            }
                        }
                    }
                    _ = &mut hold, if hold_armed => {
                        hold_armed = false;
                        let frames = live_frames(&sup, &mut client_sub, std::mem::take(&mut held), false);
                        if !frames.is_empty() {
                            last_send = tokio::time::Instant::now();
                        }
                        if write_term_frames(&mut write, &frames).await {
                            break;
                        }
                    }
                    outbound = rx.recv() => {
                        match outbound {
                            Ok(frame) => {
                                if grace_armed {
                                    if pending_grace_frames.len() < MAX_GRACE_FRAMES {
                                        pending_grace_frames.push(frame);
                                    }
                                } else {
                                    // Take what else is already queued too.
                                    let mut lagged = false;
                                    let mut next = Some(frame);
                                    while let Some(frame) = next.take() {
                                        if client_sub.should_forward(&frame) {
                                            held.push(frame);
                                        }
                                        if held.len() >= MAX_BATCH_FRAMES {
                                            break;
                                        }
                                        match rx.try_recv() {
                                            Ok(frame) => next = Some(frame),
                                            Err(broadcast::error::TryRecvError::Lagged(_)) => lagged = true,
                                            Err(_) => {}
                                        }
                                    }
                                    // A terminal that prints line by line is read a line at a
                                    // time. Sent as they come, those are thousands of tiny
                                    // messages; held for a few milliseconds they join into a few.
                                    // Output after a quiet moment (a key echo) is never held.
                                    let step = live_step(&held, lagged, last_send.elapsed());
                                    if step == LiveStep::Send {
                                        hold_armed = false;
                                        let frames = live_frames(&sup, &mut client_sub, std::mem::take(&mut held), lagged);
                                        if !frames.is_empty() {
                                            last_send = tokio::time::Instant::now();
                                        }
                                        if write_term_frames(&mut write, &frames).await {
                                            break;
                                        }
                                    } else if step == LiveStep::Hold && !hold_armed {
                                        hold_armed = true;
                                        hold.as_mut().reset(tokio::time::Instant::now() + LIVE_HOLD);
                                    }
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => {
                                if !grace_armed {
                                    // Held frames were read before the ones that were skipped:
                                    // they are ordered first, then the ring fills what is missing.
                                    hold_armed = false;
                                    let recovered = live_frames(&sup, &mut client_sub, std::mem::take(&mut held), true);
                                    if !recovered.is_empty() {
                                        last_send = tokio::time::Instant::now();
                                    }
                                    if write_term_frames(&mut write, &recovered).await {
                                        break;
                                    }
                                } else {
                                    pending_grace_frames.clear();
                                }
                            }
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
            sink.unregister_connection(conn_id);
            sup.release_all_acks();
        });
    }
}

async fn bind_first_available() -> Result<(u16, TcpListener), String> {
    for port in PORT_RANGE {
        match TcpListener::bind((HOST, port)).await {
            Ok(listener) => return Ok((port, listener)),
            Err(err) => eprintln!("[termhost] {HOST}:{port} unavailable: {err}"),
        }
    }
    Err("failed to bind termhost HTTP port 8750".to_string())
}

fn write_discovery(data_dir: &Path, port: u16, ws_addr: &str) -> Result<(), String> {
    let body =
        serde_json::to_string(&json!({ "port": port, "host": DISCOVERY_HOST, "ws_addr": ws_addr }))
            .map_err(|e| e.to_string())?;
    std::fs::write(data_dir.join(DISCOVERY_FILE), body).map_err(|e| e.to_string())
}

fn write_lock_file(data_dir: &Path) -> Result<(), String> {
    std::fs::write(data_dir.join(LOCK_FILE), std::process::id().to_string())
        .map_err(|e| e.to_string())
}

/// Daemon-owned data dir (`%LOCALAPPDATA%\com.smelterlabs.meridian` on Windows).
/// Lock, discovery, log, and the sessions-manifest all live here — not Roaming.
pub(crate) fn default_data_dir() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("com.smelterlabs.meridian")
}

/// Shared daemon token directory used by the Bridge and Runtime.
fn token_data_dir() -> PathBuf {
    std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join("com.smelterlabs.meridian")
}

#[cfg(test)]
mod tests;
