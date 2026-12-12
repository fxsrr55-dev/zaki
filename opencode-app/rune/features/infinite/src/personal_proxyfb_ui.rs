//! Personal mod UI & worker bridge for ProxyFB (`http://api.proxyfb.com`).
//!
//! Entirely self-contained behind Cargo feature `personal-proxyfb` so removing the feature flag
//! or deleting this file detaches the entire form from community builds.

use std::sync::mpsc;

use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::{BODY_MED, button};
use rune::{El, TextEdit, Tx, col, row, text};
use rune_kit::{ButtonVariant, TextArea, TextInput};

use crate::InfiniteHost;
use crate::view::{SMALL, card_box, chip, status_dot_note, toggle_row};

enum ProxyFbMsg {
    Result {
        ok: bool,
        proxy: String,
        exit_ip: String,
        location: String,
        next_change_secs: Option<u64>,
        timeout_secs: Option<u64>,
        active_key: String,
        key_index: usize,
        key_count: usize,
        message: String,
    },
    Locations(String),
}

pub struct ProxyFbUiState {
    pub enabled: bool,
    pub keys_input: TextEdit,
    pub location_input: TextEdit,
    pub busy: bool,
    pub note: Option<(bool, String)>,
    pub current_proxy: String,
    pub exit_ip: String,
    pub location: String,
    pub next_change_secs: Option<u64>,
    pub timeout_secs: Option<u64>,
    pub active_key: String,
    pub key_index: usize,
    pub key_count: usize,
    pub locations_note: String,
    tx: mpsc::Sender<ProxyFbMsg>,
    rx: mpsc::Receiver<ProxyFbMsg>,
}

impl Default for ProxyFbUiState {
    fn default() -> Self {
        let (tx, rx) = mpsc::channel();
        Self {
            enabled: false,
            keys_input: TextEdit::new(""),
            location_input: TextEdit::new(""),
            busy: false,
            note: None,
            current_proxy: String::new(),
            exit_ip: String::new(),
            location: String::new(),
            next_change_secs: None,
            timeout_secs: None,
            active_key: String::new(),
            key_index: 0,
            key_count: 0,
            locations_note: String::new(),
            tx,
            rx,
        }
    }
}

impl ProxyFbUiState {
    pub fn load_from_disk(&mut self) {
        let cfg = infinite_core::personal_proxyfb::load_config();
        self.enabled = cfg.enabled;
        self.keys_input = TextEdit::new(&cfg.keys_text);
        self.location_input = TextEdit::new(&cfg.location);
        self.key_count = infinite_core::personal_proxyfb::parse_keys(&cfg.keys_text).len();
        self.key_index = cfg.active_key_index;
        if let Some(st) = infinite_core::personal_proxyfb::cached_status() {
            self.apply_status(st);
        }
    }

    fn config_snapshot(&self) -> infinite_core::personal_proxyfb::ProxyFbConfig {
        let existing = infinite_core::personal_proxyfb::load_config();
        infinite_core::personal_proxyfb::ProxyFbConfig {
            enabled: self.enabled,
            keys_text: self.keys_input.text.trim().to_string(),
            location: self.location_input.text.trim().to_string(),
            active_key_index: existing.active_key_index,
        }
    }

    fn apply_status(&mut self, st: infinite_core::personal_proxyfb::ProxyFbStatus) {
        self.note = Some((st.ok, st.message));
        if !st.proxy.is_empty() {
            self.current_proxy = st.proxy;
        }
        if !st.exit_ip.is_empty() {
            self.exit_ip = st.exit_ip;
        }
        if !st.location.is_empty() {
            self.location = st.location;
        }
        self.next_change_secs = st.next_change_secs;
        self.timeout_secs = st.timeout_secs;
        self.active_key = st.active_key;
        self.key_index = st.key_index;
        self.key_count = st.key_count;
    }
}

pub fn poll(host: &mut dyn InfiniteHost) -> bool {
    let mut changed = false;
    loop {
        let msg = host.infinite_mut().proxyfb.rx.try_recv().ok();
        let Some(msg) = msg else { break };
        changed = true;
        let st = host.infinite_mut();
        match msg {
            ProxyFbMsg::Result {
                ok,
                proxy,
                exit_ip,
                location,
                next_change_secs,
                timeout_secs,
                active_key,
                key_index,
                key_count,
                message,
            } => {
                st.proxyfb.busy = false;
                st.proxyfb.note = Some((ok, message.clone()));
                if !proxy.is_empty() {
                    st.proxyfb.current_proxy = proxy;
                }
                if !exit_ip.is_empty() {
                    st.proxyfb.exit_ip = exit_ip.clone();
                    if st.mode == "PROXY" && st.proxyfb.enabled {
                        st.current_ip = exit_ip;
                    }
                }
                if !location.is_empty() {
                    st.proxyfb.location = location;
                }
                st.proxyfb.next_change_secs = next_change_secs;
                st.proxyfb.timeout_secs = timeout_secs;
                st.proxyfb.active_key = active_key;
                st.proxyfb.key_index = key_index;
                st.proxyfb.key_count = key_count;
                if ok && !message.is_empty() {
                    st.status_ok = Some(true);
                    st.status_message = message;
                }
            }
            ProxyFbMsg::Locations(note) => {
                st.proxyfb.busy = false;
                st.proxyfb.locations_note = note;
            }
        }
    }
    changed
}

fn send_result(
    tx: &mpsc::Sender<ProxyFbMsg>,
    waker: &Option<rune::Waker>,
    res: Result<infinite_core::personal_proxyfb::ProxyFbStatus, String>,
) {
    let msg = match res {
        Ok(s) => ProxyFbMsg::Result {
            ok: s.ok,
            proxy: s.proxy,
            exit_ip: s.exit_ip,
            location: s.location,
            next_change_secs: s.next_change_secs,
            timeout_secs: s.timeout_secs,
            active_key: s.active_key,
            key_index: s.key_index,
            key_count: s.key_count,
            message: s.message,
        },
        Err(e) => ProxyFbMsg::Result {
            ok: false,
            proxy: String::new(),
            exit_ip: String::new(),
            location: String::new(),
            next_change_secs: None,
            timeout_secs: None,
            active_key: String::new(),
            key_index: 0,
            key_count: 0,
            message: e,
        },
    };
    let _ = tx.send(msg);
    if let Some(w) = waker {
        w();
    }
}

fn save_snapshot(host: &mut dyn InfiniteHost) -> bool {
    let st = host.infinite_mut();
    let cfg = st.proxyfb.config_snapshot();
    let count = infinite_core::personal_proxyfb::parse_keys(&cfg.keys_text).len();
    st.proxyfb.key_count = count;
    if let Err(e) = infinite_core::personal_proxyfb::save_config(&cfg) {
        st.proxyfb.note = Some((false, format!("Failed saving ProxyFB config: {e}")));
        return false;
    }
    true
}

pub fn toggle_enabled(host: &mut dyn InfiniteHost) {
    let st = host.infinite_mut();
    st.proxyfb.enabled = !st.proxyfb.enabled;
    if save_snapshot(host) {
        let st = host.infinite_mut();
        let count = st.proxyfb.key_count;
        st.proxyfb.note = Some((
            true,
            if !st.proxyfb.enabled {
                "ProxyFB personal integration disabled (Proxy mode uses your list / free list).".into()
            } else if count == 0 {
                "Enabled. Paste at least one ProxyFB API key and press Save.".into()
            } else {
                format!("ProxyFB active ({count} key(s)). Pick Proxy in bottom bar to route through it.")
            },
        ));
    }
}

pub fn save_now(host: &mut dyn InfiniteHost) {
    if save_snapshot(host) {
        let st = host.infinite_mut();
        let count = st.proxyfb.key_count;
        st.proxyfb.note = Some((true, format!("Saved {count} ProxyFB key(s).")));
    }
}

pub fn use_proxy_mode_now(host: &mut dyn InfiniteHost) {
    host.infinite_mut().proxyfb.enabled = true;
    if save_snapshot(host) {
        let st = host.infinite();
        if st.proxyfb.key_count == 0 {
            host.infinite_mut().proxyfb.note = Some((false, "Enter at least one ProxyFB API key first.".into()));
            return;
        }
        crate::select_mode(host, "PROXY".into());
    }
}

pub fn check_current_now(host: &mut dyn InfiniteHost) {
    if !save_snapshot(host) {
        return;
    }
    let waker = host.waker();
    let st = host.infinite_mut();
    if st.proxyfb.busy {
        return;
    }
    st.proxyfb.busy = true;
    st.proxyfb.note = Some((true, "Checking current ProxyFB lease (getProxy)…".into()));
    let tx = st.proxyfb.tx.clone();
    infinite_core::watch::runtime().spawn(async move {
        let res = infinite_core::personal_proxyfb::get_current_proxy().await;
        send_result(&tx, &waker, res);
    });
}

pub fn rotate_now(host: &mut dyn InfiniteHost) {
    if !save_snapshot(host) {
        return;
    }
    let waker = host.waker();
    let st = host.infinite_mut();
    if st.proxyfb.busy {
        return;
    }
    st.proxyfb.busy = true;
    st.proxyfb.note = Some((true, "Requesting new IP from ProxyFB (changeProxy)…".into()));
    let tx = st.proxyfb.tx.clone();
    infinite_core::watch::runtime().spawn(async move {
        let res = infinite_core::personal_proxyfb::change_proxy(None).await;
        send_result(&tx, &waker, res);
    });
}

pub fn fetch_locations_now(host: &mut dyn InfiniteHost) {
    let waker = host.waker();
    let st = host.infinite_mut();
    if st.proxyfb.busy {
        return;
    }
    st.proxyfb.busy = true;
    st.proxyfb.locations_note = "Fetching locations…".into();
    let tx = st.proxyfb.tx.clone();
    infinite_core::watch::runtime().spawn(async move {
        let text = match infinite_core::personal_proxyfb::fetch_locations().await {
            Ok(list) => list,
            Err(e) => e,
        };
        let _ = tx.send(ProxyFbMsg::Locations(text));
        if let Some(w) = waker {
            w();
        }
    });
}

pub fn clear_now(host: &mut dyn InfiniteHost) {
    let st = host.infinite_mut();
    st.proxyfb.enabled = false;
    st.proxyfb.keys_input = TextEdit::new("");
    st.proxyfb.location_input = TextEdit::new("");
    st.proxyfb.current_proxy.clear();
    st.proxyfb.exit_ip.clear();
    st.proxyfb.location.clear();
    st.proxyfb.next_change_secs = None;
    st.proxyfb.timeout_secs = None;
    st.proxyfb.active_key.clear();
    st.proxyfb.key_index = 0;
    st.proxyfb.key_count = 0;
    st.proxyfb.locations_note.clear();
    if save_snapshot(host) {
        host.infinite_mut().proxyfb.note = Some((true, "Cleared personal ProxyFB settings.".into()));
    }
}

fn info_row(p: &Pal, label: &str, value: &str) -> El {
    row()
        .w_full()
        .gap(12.0)
        .center_y()
        .child(text(label.to_owned()).font(SMALL).color(p.faint).w(120.0))
        .child(
            text(if value.is_empty() { "—" } else { value }.to_owned())
                .font(SMALL)
                .color(p.text)
                .wrap(),
        )
}

pub fn settings_body<H: InfiniteHost + 'static>(s: &H, p: &Pal) -> El {
    let st = &s.infinite().proxyfb;
    let busy = st.busy || s.infinite().busy;

    let toggle = toggle_row::<H>(
        p,
        "inf-proxyfb-toggle",
        "Route Proxy mode through ProxyFB",
        "When enabled, clicking Proxy, Change IP, or Auto-rotate drives ProxyFB changeProxy/getProxy instead of free proxy lists. Stored separately in personal-proxyfb.json.",
        st.enabled,
        |s, tx| {
            tx.instant();
            toggle_enabled(s);
        },
    );

    let connect_btn = chip::<H>(p, "inf-proxyfb-connect", "Save & Switch to Proxy Mode", true, busy, "")
        .on_press(|s: &mut H, tx: &mut Tx| {
            tx.instant();
            use_proxy_mode_now(s);
        });

    let save_btn = chip::<H>(p, "inf-proxyfb-save", "Save", false, busy, "")
        .on_press(|s: &mut H, tx: &mut Tx| {
            tx.instant();
            save_now(s);
        });

    let check_btn = button("Check current (getProxy)", ButtonVariant::Ghost)
        .disabled(busy)
        .on_press(|s: &mut H, tx: &mut Tx| {
            tx.instant();
            check_current_now(s);
        })
        .build(&kit(p));

    let rotate_btn = button("New IP (changeProxy)", ButtonVariant::Ghost)
        .disabled(busy)
        .on_press(|s: &mut H, tx: &mut Tx| {
            tx.instant();
            rotate_now(s);
        })
        .build(&kit(p));

    let loc_btn = button("Check locations", ButtonVariant::Ghost)
        .disabled(busy)
        .on_press(|s: &mut H, tx: &mut Tx| {
            tx.instant();
            fetch_locations_now(s);
        })
        .build(&kit(p));

    let clear_btn = button("Clear", ButtonVariant::Ghost)
        .disabled(busy)
        .on_press(|s: &mut H, tx: &mut Tx| {
            tx.instant();
            clear_now(s);
        })
        .build(&kit(p));

    let mut actions = row()
        .w_full()
        .gap(8.0)
        .wrap()
        .center_y()
        .child(connect_btn)
        .child(save_btn)
        .child(check_btn)
        .child(rotate_btn)
        .child(clear_btn);
    if let Some((ok, msg)) = &st.note {
        actions = actions.child(status_dot_note(p, *ok, msg));
    }

    let mut loc_row = row()
        .w_full()
        .gap(10.0)
        .wrap()
        .center_y()
        .child(
            TextInput::new(&st.location_input)
                .placeholder("0 (random)")
                .label("Location ID")
                .width(Some(120.0))
                .height(34.0)
                .on_edit(|s: &mut H| &mut s.infinite_mut().proxyfb.location_input)
                .build(&kit(p)),
        )
        .child(loc_btn);
    if !st.locations_note.is_empty() {
        loc_row = loc_row.child(text(st.locations_note.clone()).font(SMALL).color(p.muted).wrap());
    }

    let key_display = if st.active_key.is_empty() {
        if st.key_count > 0 {
            format!("{} key(s) configured", st.key_count)
        } else {
            String::new()
        }
    } else if st.key_count > 1 {
        format!("Key {}/{} ({})", st.key_index + 1, st.key_count, st.active_key)
    } else {
        st.active_key.clone()
    };

    col()
        .key("inf-proxyfb-body")
        .w_full()
        .gap(18.0)
        .child(card_box(
            p,
            "inf-proxyfb-card-toggle",
            "ProxyFB (Personal Mod)",
            "Direct integration with api.proxyfb.com (changeProxy.php & getProxy.php). Isolated behind the `personal-proxyfb` feature flag.",
            toggle,
        ))
        .child(card_box(
            p,
            "inf-proxyfb-card-keys",
            "API Key(s) & Location",
            "Paste one key or several keys (one per line or comma-separated). Multiple keys rotate in round-robin order to skip per-key cooldowns.",
            col()
                .w_full()
                .gap(12.0)
                .child(text("ProxyFB API Key(s)").font(BODY_MED).color(p.text))
                .child(
                    TextArea::new(&st.keys_input)
                        .rows(4)
                        .scroll_bar(true)
                        .placeholder("Paste ProxyFB API key(s), one per line")
                        .on_edit(|s: &mut H| &mut s.infinite_mut().proxyfb.keys_input)
                        .build(&kit(p)),
                )
                .child(text("Location ID (optional)").font(BODY_MED).color(p.text))
                .child(loc_row)
                .child(actions),
        ))
        .child(card_box(
            p,
            "inf-proxyfb-card-status",
            "Live ProxyFB Session",
            "Values returned by the latest getProxy / changeProxy call.",
            col()
                .w_full()
                .gap(6.0)
                .child(info_row(p, "Upstream proxy", &st.current_proxy))
                .child(info_row(p, "Exit IP", &st.exit_ip))
                .child(info_row(p, "Active key", &key_display))
                .child(info_row(p, "Location", &st.location))
                .child(info_row(
                    p,
                    "Remaining TTL",
                    &st.timeout_secs.map(|v| format!("{v}s")).unwrap_or_default(),
                ))
                .child(info_row(
                    p,
                    "Next change wait",
                    &st.next_change_secs.map(|v| format!("{v}s")).unwrap_or_default(),
                )),
        ))
}
