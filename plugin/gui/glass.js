// Theme-native surface tokens and layout helpers that follow OpenCode's active color theme
// (`Theme.Resolve(...)` stored on `state.themeColors`), with clean dark/light fallbacks.
// CommonJS: required by gui/init.js, gui/settings.js, and gui/status.js.

function isDarkTheme(state) {
    const scheme = state && state.theme && state.theme.scheme;
    return scheme !== "light";
}

function normalizeHex6(raw, fallback) {
    const s = String(raw || "").trim();
    if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
    if (/^#[0-9a-fA-F]{8}$/.test(s)) return s.slice(0, 7).toLowerCase();
    return fallback;
}

function resolved(state, key, fallback) {
    const map = state && state.themeColors;
    const raw = map && map[key];
    return normalizeHex6(raw, fallback);
}

function accentHex(look, state, dark) {
    const override = String((look && look.accentColor) || "").trim();
    if (/^#[0-9a-fA-F]{6}$/.test(override)) return override.toLowerCase();
    return resolved(state, "accent", dark ? "#3b82f6" : "#2563eb");
}

function withAlpha(hex6, aa) {
    return `${hex6}${aa}`;
}

// Palette: one accent for active/primary, semantic colors only for state.
// Three surface tiers — app backdrop, card, raised control — with hairline separators.
function palette(ui, look, state) {
    const dark = isDarkTheme(state);
    const bgBase = resolved(state, "bgBase", dark ? "#16191f" : "#f6f7f9");
    const bgWeak = resolved(state, "bgWeak", dark ? "#111318" : "#eef0f4");
    const surface1 = resolved(state, "surface1", dark ? "#1c2028" : "#ffffff");
    const surface2 = resolved(state, "surface2", dark ? "#232833" : "#f1f3f7");
    const borderBase = resolved(state, "borderBase", dark ? "#323946" : "#d8dde6");
    const borderWeak = resolved(state, "borderWeak", dark ? "#2a303c" : "#e5e8ef");
    const accent = accentHex(look, state, dark);
    const textStrong = resolved(state, "textStrong", dark ? "#f3f4f6" : "#111827");
    const textBase = resolved(state, "textBase", dark ? "#d9dee7" : "#1f2937");
    const textWeak = resolved(state, "textWeak", dark ? "#9aa3b2" : "#525c6c");
    const textDanger = resolved(state, "danger", dark ? "#f87171" : "#dc2626");
    const textSuccess = resolved(state, "success", dark ? "#34d399" : "#059669");
    const textWarning = resolved(state, "warning", dark ? "#fbbf24" : "#d97706");

    const cardAlpha = dark ? "fa" : "ff";
    const headerAlpha = dark ? "f4" : "ff";
    const hair = dark ? "14" : "1a";
    const hairSoft = dark ? "0d" : "12";

    return {
        dark,
        accent,
        accentSoft: ui.hex(withAlpha(accent, dark ? "26" : "1c")),
        accentLine: ui.hex(withAlpha(accent, dark ? "66" : "55")),
        backdrop: [ui.hex(bgBase), ui.hex(bgWeak)],
        orbAccent: [ui.hex(withAlpha(accent, dark ? "14" : "0c")), ui.hex(withAlpha(accent, "00"))],
        outerBorder: ui.hex(withAlpha(borderBase, dark ? "cc" : "e0")),
        outerRim: [ui.hex("#ffffff00"), ui.hex(dark ? "#ffffff1f" : "#ffffffdd"), ui.hex("#ffffff00")],
        headerFill: [ui.hex(withAlpha(surface1, headerAlpha)), ui.hex(withAlpha(surface1, cardAlpha))],
        cardGradient: [ui.hex(withAlpha(surface1, cardAlpha)), ui.hex(withAlpha(surface1, cardAlpha))],
        cardBorder: ui.hex(withAlpha(borderBase, dark ? "88" : "cc")),
        cardHairline: ui.hex(dark ? "#ffffff0f" : "#00000012"),
        cardRim: [ui.hex("#ffffff00"), ui.hex(dark ? "#ffffff12" : "#00000008"), ui.hex("#ffffff00")],
        rowFill: ui.hex(withAlpha(surface2, dark ? "66" : "80")),
        rowHover: ui.hex(withAlpha(surface2, dark ? "99" : "c0")),
        rowBorder: ui.hex(withAlpha(borderWeak, dark ? "66" : "aa")),
        rowActiveFill: ui.hex(withAlpha(accent, dark ? "22" : "16")),
        rowActiveBorder: ui.hex(withAlpha(accent, dark ? "66" : "55")),
        rowActiveHover: ui.hex(withAlpha(accent, dark ? "2e" : "20")),
        fieldFill: ui.hex(withAlpha(bgWeak, dark ? "cc" : "e8")),
        fieldBorder: ui.hex(withAlpha(borderBase, dark ? "66" : "99")),
        switchOnFill: ui.hex(accent),
        switchOnBorder: ui.hex(withAlpha(accent, "aa")),
        switchOffFill: ui.hex(dark ? "#ffffff1c" : "#00000016"),
        switchOffBorder: ui.hex(withAlpha(borderBase, dark ? "55" : "88")),
        chipIdle: ui.hex(withAlpha(surface2, dark ? "b0" : "d8")),
        chipIdleHover: ui.hex(withAlpha(borderBase, dark ? "66" : "66")),
        chipIdleBorder: ui.hex("#00000000"),
        chipActiveFill: ui.hex(accent),
        chipActiveHover: ui.hex(withAlpha(accent, "e6")),
        chipActiveBorder: ui.hex(withAlpha(accent, "cc")),
        chipActiveText: ui.hex("#ffffff"),
        divider: ui.hex(withAlpha(borderWeak, dark ? "99" : "cc")),
        dividerSoft: ui.hex(dark ? "#ffffff0f" : "#00000012"),
        hairline: ui.hex(withAlpha(borderBase, hair)),
        hairlineSoft: ui.hex(withAlpha(borderBase, hairSoft)),
        barBg: ui.hex(withAlpha(surface1, dark ? "f0" : "fa")),
        sidebarBg: ui.hex(withAlpha(surface1, dark ? "f2" : "ff")),
        textStrong: ui.hex(textStrong),
        textBase: ui.hex(textBase),
        textWeak: ui.hex(textWeak),
        textDanger: ui.hex(textDanger),
        textSuccess: ui.hex(textSuccess),
        textWarning: ui.hex(textWarning),
        textOnAccent: ui.hex("#ffffff"),
    };
}

function inkOf(look) {
    const raw = String((look && look.textColor) || "").trim();
    return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw : undefined;
}

function glassText(ui, kind, look, state) {
    const g = palette(ui, look, state);
    const ink = inkOf(look);
    switch (kind) {
        case "strong": return ink ? ui.hex(ink) : g.textStrong;
        case "base": return ink ? ui.hex(ink) : g.textBase;
        case "danger": return g.textDanger;
        case "success": return g.textSuccess;
        case "warning": return g.textWarning;
        default: return g.textWeak;
    }
}

// Dialog header: pinned surface with one hairline rule, no gradient chrome.
function glassHeader(ui, key, title, description, look, state) {
    const g = palette(ui, look, state);
    const ink = inkOf(look);
    return ui.col(
        {
            key,
            w: "full",
            px: 20,
            py: 14,
            gap: 3,
            fill: g.headerFill[0],
        },
        [
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.box({ w: 8, h: 8, radius: 4, fill: ui.hex(g.accent), shrink: false }),
                ui.text(title, { size: 15, weight: "semibold", color: ink ? ui.hex(ink) : g.textStrong }),
            ]),
            description ? ui.text(description, { size: 12, color: g.textWeak, wrap: true }) : null,
            ui.box({ key: `${key}-rule`, w: "full", h: 1, fill: g.dividerSoft, mt: 9 }),
        ].filter(Boolean),
    );
}

function wrapSurface(ui, key, look, state, headerNode, scrollBody, opts) {
    const g = palette(ui, look, state);
    const o = opts || {};
    // Fit::Content dialogs (size "normal") measure their child's natural height; forcing
    // h:"full"/grow inside them collapses the body to the header. Only fixed-size dialogs
    // (large/x-large) and bounded panels fill their parent.
    const fitContent = o.fit === "content";
    const layers = [
        // One soft accent bloom in the corner; nothing else competes with content.
        ui.box({
            key: `${key}-accent-glow`,
            gradient: g.orbAccent,
            radial: 560,
            cx: 0.92,
            cy: 0.04,
            pin: { left: 0, top: 0, right: 0, bottom: 0 },
        }),
        o.borderWidth === 0
            ? null
            : ui.box({
                  key: `${key}-outer-rim`,
                  h: 1,
                  gradient: g.outerRim,
                  angle: 90,
                  pin: { left: 20, top: 0, right: 20 },
              }),
        ui.col(
            fitContent
                ? { key: `${key}-fg`, w: "full", gap: 0, fill: g.backdrop[0] }
                : { key: `${key}-fg`, w: "full", h: "full", gap: 0, grow: 1, minH: 0, fill: g.backdrop[0] },
            [headerNode, scrollBody].filter(Boolean),
        ),
    ].filter(Boolean);

    // Host dialogs already draw their own elevation ring; the plugin surface adds no
    // second border on top of it.
    return ui.box(
        fitContent
            ? {
                  key,
                  w: "full",
                  clip: true,
                  radius: o.radius !== undefined ? o.radius : 14,
                  gradient: g.backdrop,
                  angle: 165,
              }
            : {
                  key,
                  w: "full",
                  h: "full",
                  grow: 1,
                  minH: 0,
                  clip: true,
                  radius: o.radius !== undefined ? o.radius : 14,
                  gradient: g.backdrop,
                  angle: 165,
              },
        layers,
    );
}

// Card: one surface fill, one hairline border. No inner rim gradient.
function glassCard(ui, key, title, hint, children, look, state) {
    const g = palette(ui, look, state);
    const ink = inkOf(look);
    const body = (children || []).filter(Boolean);
    return ui.box(
        {
            key,
            w: "full",
            clip: true,
            radius: 12,
            fill: g.cardGradient[0],
            border: g.cardBorder,
            borderWidth: 1,
        },
        [
            ui.col(
                { key: `${key}-inner`, w: "full", gap: 10, pad: 16 },
                [
                    title || hint
                        ? ui.col({ w: "full", gap: 3 }, [
                              title ? ui.text(title, { size: 13, weight: "semibold", color: ink ? ui.hex(ink) : g.textStrong }) : null,
                              hint ? ui.text(hint, { size: 12, color: g.textWeak, wrap: true }) : null,
                          ].filter(Boolean))
                        : null,
                    ...body,
                ].filter(Boolean),
            ),
        ],
    );
}

function glassSwitch(ui, key, label, checked, onChange, disabled, look, state) {
    const g = palette(ui, look, state);
    const on = !!checked;
    return ui.box(
        {
            key,
            role: "switch",
            label,
            disabled: !!disabled,
            w: 42,
            h: 22,
            shrink: false,
            radius: 999,
            fill: on ? g.switchOnFill : g.switchOffFill,
            border: on ? g.switchOnBorder : g.switchOffBorder,
            borderWidth: 1,
            opacity: disabled ? 0.5 : 1,
            cursor: disabled ? "not-allowed" : "pointer",
            pressScale: 0.94,
            hoverTransition: 0.15,
            onPress: disabled ? undefined : () => onChange(!on),
        },
        [
            ui.box({
                key: `${key}-knob`,
                w: 16,
                h: 16,
                radius: 999,
                fill: ui.hex("#ffffff"),
                shadow: "raised",
                pin: on ? { right: 2, top: 2 } : { left: 2, top: 2 },
            }),
        ],
    );
}

function glassToggleRow(ui, id, title, description, checked, onChange, disabled, look, state) {
    const g = palette(ui, look, state);
    const ink = inkOf(look);
    return ui.row(
        {
            key: id,
            w: "full",
            px: 16,
            py: 12,
            gap: 16,
            align: "center",
        },
        [
            ui.col({ grow: 1, minW: 0, gap: 3 }, [
                ui.text(title, { size: 13, weight: "medium", color: ink ? ui.hex(ink) : g.textStrong }),
                description ? ui.text(description, { size: 12, color: g.textWeak, wrap: true }) : null,
            ].filter(Boolean)),
            glassSwitch(ui, `${id}-switch`, title, checked, onChange, disabled, look, state),
        ],
    );
}

function glassSelectRow(ui, key, title, description, active, onPress, look, state) {
    const g = palette(ui, look, state);
    const ink = inkOf(look);
    return ui.row(
        {
            key,
            role: "button",
            w: "full",
            px: 16,
            py: 11,
            gap: 12,
            align: "center",
            fill: active ? g.rowActiveFill : undefined,
            hover: active ? undefined : g.rowHover,
            cursor: "pointer",
            pressScale: 0.99,
            hoverTransition: 0.15,
            onPress,
        },
        [
            ui.box({
                key: `${key}-rail`,
                w: 3,
                h: 22,
                radius: 999,
                fill: active ? ui.hex(g.accent) : ui.hex("#00000000"),
                shrink: false,
            }),
            ui.col({ grow: 1, minW: 0, gap: 3 }, [
                ui.text(title, { size: 13, weight: active ? "semibold" : "medium", color: ink ? ui.hex(ink) : g.textStrong }),
                description ? ui.text(description, { size: 12, color: g.textWeak, wrap: true }) : null,
            ].filter(Boolean)),
            active
                ? ui.row({ gap: 5, align: "center", shrink: false }, [
                      ui.box({ w: 7, h: 7, radius: 4, fill: ui.hex(g.accent) }),
                      ui.text("Active", { size: 11, weight: "medium", color: g.textSuccess }),
                  ])
                : null,
        ].filter(Boolean),
    );
}

function glassFieldShell(ui, key, child, opts, look, state) {
    const g = palette(ui, look, state);
    const o = opts || {};
    return ui.row(
        {
            key,
            w: o.w || "full",
            h: 32,
            px: 10,
            radius: 8,
            fill: g.fieldFill,
            border: g.fieldBorder,
            borderWidth: 1,
            opacity: o.disabled ? 0.55 : 1,
            align: "center",
        },
        [child],
    );
}

function glassMultilineShell(ui, key, child, opts, look, state) {
    const g = palette(ui, look, state);
    const o = opts || {};
    return ui.box(
        {
            key,
            w: o.w || "full",
            clip: true,
            radius: 8,
            fill: g.fieldFill,
            border: g.fieldBorder,
            borderWidth: 1,
            opacity: o.disabled ? 0.55 : 1,
        },
        [child],
    );
}

// Chip: solid accent when active, flat neutral otherwise. No outline on idle, no gradient.
function glassChip(ui, key, label, active, disabled, onPress, help, look, state, opts) {
    const g = palette(ui, look, state);
    const o = opts || {};
    return ui.box(
        {
            key,
            role: "button",
            label,
            help,
            disabled: !!disabled,
            minW: o.minW,
            px: o.px !== undefined ? o.px : 12,
            py: o.py !== undefined ? o.py : 6,
            radius: 8,
            fill: active ? g.chipActiveFill : g.chipIdle,
            hover: active ? g.chipActiveHover : g.chipIdleHover,
            border: active ? g.chipActiveBorder : g.chipIdleBorder,
            borderWidth: active ? 1 : 0,
            pressScale: 0.97,
            hoverTransition: 0.15,
            opacity: disabled ? 0.5 : 1,
            align: "center",
            justify: "center",
            shrink: false,
            onPress: disabled ? undefined : onPress,
        },
        [ui.text(label, { size: 12, weight: active ? "semibold" : "medium", color: active ? g.chipActiveText : g.textBase, noWrap: true })],
    );
}

function glassTabRail(ui, key, items, activeId, onPick, look, state) {
    return ui.row(
        { key, w: "full", gap: 4, wrap: true, align: "center" },
        items.map(([id, label]) =>
            glassChip(ui, `inf-tab-${id}`, label, activeId === id, false, () => onPick(id), undefined, look, state),
        ),
    );
}

// ---------------------------------------------------------------- 2-pane layout primitives

function navGroup(ui, key, label, items, activeId, onPick, look, state) {
    const g = palette(ui, look, state);
    return ui.col(
        { key, w: "full", gap: 1 },
        [
            ui.box({ px: 10, pt: 14, pb: 4 }, [
                ui.text(label.toUpperCase(), { size: 10, weight: "semibold", tracking: 0.8, color: g.textWeak }),
            ]),
            ...items.map(([id, title]) => {
                const active = activeId === id;
                return ui.row(
                    {
                        key: `inf-nav-${id}`,
                        role: "tab",
                        label: title,
                        w: "full",
                        px: 10,
                        py: 7,
                        gap: 8,
                        radius: 8,
                        align: "center",
                        fill: active ? g.rowActiveFill : undefined,
                        hover: active ? undefined : g.rowHover,
                        cursor: "pointer",
                        pressScale: 0.99,
                        hoverTransition: 0.15,
                        onPress: () => onPick(id),
                    },
                    [
                        ui.box({
                            key: `inf-nav-bar-${id}`,
                            w: 3,
                            h: 14,
                            radius: 999,
                            fill: active ? ui.hex(g.accent) : ui.hex("#00000000"),
                            shrink: false,
                        }),
                        ui.text(title, {
                            size: 13,
                            weight: active ? "semibold" : "regular",
                            color: active ? g.textStrong : g.textBase,
                            noWrap: true,
                        }),
                    ],
                );
            }),
        ],
    );
}

function pageHeader(ui, key, title, description, look, state) {
    const g = palette(ui, look, state);
    const ink = inkOf(look);
    return ui.col({ key, w: "full", gap: 4, pb: 2 }, [
        ui.text(title, { size: 22, weight: "semibold", color: ink ? ui.hex(ink) : g.textStrong }),
        description ? ui.text(description, { size: 13, color: g.textWeak, wrap: true }) : null,
    ].filter(Boolean));
}

// Section: title outside the card, rows inside one clean surface separated by hairlines.
function sectionGroup(ui, key, title, hint, rows, look, state) {
    const g = palette(ui, look, state);
    const ink = inkOf(look);
    const list = (rows || []).filter(Boolean);
    const children = [];
    for (let i = 0; i < list.length; i += 1) {
        if (i > 0) {
            children.push(ui.box({ key: `${key}-div-${i}`, w: "full", h: 1, fill: g.dividerSoft }));
        }
        children.push(list[i]);
    }
    return ui.col({ key, w: "full", gap: 8 }, [
        title || hint
            ? ui.row({ w: "full", gap: 8, px: 2, align: "center" }, [
                  title ? ui.text(title, { size: 13, weight: "semibold", color: ink ? ui.hex(ink) : g.textStrong }) : null,
                  hint ? ui.text(hint, { size: 12, color: g.textWeak, wrap: true, grow: 1 }) : null,
              ].filter(Boolean))
            : null,
        ui.box(
            {
                key: `${key}-box`,
                w: "full",
                clip: true,
                radius: 12,
                fill: g.cardGradient[0],
                border: g.cardBorder,
                borderWidth: 1,
            },
            [ui.col({ key: `${key}-list`, w: "full", gap: 0 }, children)],
        ),
    ].filter(Boolean));
}

function settingRow(ui, key, title, description, control, look, state) {
    const g = palette(ui, look, state);
    const ink = inkOf(look);
    return ui.row(
        { key, w: "full", px: 16, py: 12, gap: 16, align: "center" },
        [
            ui.col({ grow: 1, minW: 0, gap: 3 }, [
                ui.text(title, { size: 13, weight: "medium", color: ink ? ui.hex(ink) : g.textStrong }),
                description ? ui.text(description, { size: 12, color: g.textWeak, wrap: true }) : null,
            ].filter(Boolean)),
            control
                ? ui.row({ gap: 6, align: "center", shrink: false }, Array.isArray(control) ? control.filter(Boolean) : [control])
                : null,
        ].filter(Boolean),
    );
}

function settingBlock(ui, key, children) {
    return ui.col({ key, w: "full", px: 16, py: 14, gap: 10 }, (children || []).filter(Boolean));
}

function inlineToggleRow(ui, id, title, description, checked, onChange, disabled, look, state) {
    return glassToggleRow(ui, id, title, description, checked, onChange, disabled, look, state);
}

function statGridRow(ui, key, label, value, look, state) {
    const g = palette(ui, look, state);
    return ui.row({ key, w: "full", px: 16, py: 9, gap: 12, align: "center" }, [
        ui.text(label, { size: 12, color: g.textWeak, w: 140, shrink: false }),
        ui.text(value && String(value).length ? String(value) : "\u2014", {
            size: 12,
            weight: "medium",
            color: g.textBase,
            tabular: true,
            selectable: true,
            wrap: true,
        }),
    ]);
}

function sidebarPanel(ui, key, content, look, state) {
    const g = palette(ui, look, state);
    return ui.frame(
        {
            key,
            w: 224,
            h: "full",
            shrink: false,
            fill: g.sidebarBg,
            border: g.dividerSoft,
            borderSides: { top: 0, right: 1, bottom: 0, left: 0 },
        },
        [
            ui.col({ key: `${key}-inner`, w: "full", h: "full", minH: 0, px: 12, py: 14, gap: 2 }, content.filter(Boolean)),
        ],
    );
}

module.exports = {
    palette,
    glassHeader,
    wrapSurface,
    glassCard,
    glassSwitch,
    glassToggleRow,
    glassSelectRow,
    glassFieldShell,
    glassMultilineShell,
    glassText,
    inkOf,
    glassChip,
    glassTabRail,
    navGroup,
    pageHeader,
    sectionGroup,
    settingRow,
    settingBlock,
    inlineToggleRow,
    statGridRow,
    sidebarPanel,
    isDarkTheme,
};
