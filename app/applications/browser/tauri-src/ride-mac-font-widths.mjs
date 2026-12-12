// Copyright (C) 2026 R-IDE contributors.
// SPDX-License-Identifier: MIT

// Measure the stock desktop fonts without making WebKit lay out the
// workbench during the first editor open. Custom font options use the DOM reader.
const RIDE_MAC_CODE_FONT = "'JetBrains Mono', Menlo, 'Cascadia Mono', Consolas, Monaco, 'DejaVu Sans Mono', 'Liberation Mono', 'Apple Color Emoji', 'Segoe UI Emoji', 'Noto Color Emoji', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', monospace";
const MONACO_MAC_FONT = "Menlo, Monaco, 'Courier New', monospace";
const RIDE_UI_FONT_PROPERTY = '--theia-ui-font-family';
const RIDE_UI_FONT_REFERENCE = 'var(--theia-ui-font-family)';
const RIDE_UI_FONT = '"Inter", "Segoe UI", system-ui, sans-serif';
const RIDE_FONT_STYLES = [
    [0 /* CharWidthRequestType.Regular */, 'normal'],
    [1 /* CharWidthRequestType.Italic */, 'italic normal'],
    [2 /* CharWidthRequestType.Bold */, 'bold'],
];
export function readRideMacFontWidths(targetWindow, fontInfo, requests) {
    const { document } = targetWindow;
    const chrome = document.body?.dataset;
    if (chrome?.rideRuntime !== 'tauri' || chrome.ridePlatform !== 'macos'
        || fontInfo.fontWeight !== 'normal' || fontInfo.letterSpacing !== 0
        || fontInfo.fontFeatureSettings !== '"liga" off, "calt" off'
        || fontInfo.fontVariationSettings !== 'normal') {
        return false;
    }
    const code = (fontInfo.fontFamily === RIDE_MAC_CODE_FONT && fontInfo.fontSize === 16)
        || (fontInfo.fontFamily === MONACO_MAC_FONT && fontInfo.fontSize === 12);
    const ui = fontInfo.fontFamily === RIDE_UI_FONT_REFERENCE && fontInfo.fontSize === 13;
    if (!code && !ui) {
        return false;
    }
    let family = fontInfo.getMassagedFontFamily();
    if (ui) {
        const value = targetWindow.getComputedStyle(document.body).getPropertyValue(RIDE_UI_FONT_PROPERTY).trim();
        if (value !== RIDE_UI_FONT) {
            return false;
        }
        family = family.replace(RIDE_UI_FONT_REFERENCE, value);
    }
    const context = document.createElement('canvas').getContext('2d');
    if (!context) {
        return false;
    }
    for (const [type, style] of RIDE_FONT_STYLES) {
        context.font = style + ' ' + fontInfo.fontSize + 'px ' + family;
        for (const request of requests) {
            if (request.type !== type) {
                continue;
            }
            const text = request.chr === ' ' ? '\u00a0' : request.chr;
            // The proportional UI font needs repeated glyphs to account for
            // its kerning. The code fonts use single glyphs.
            const advance = ui ? context.measureText(text.repeat(256)).width : context.measureText(text).width * 256;
            const width = Math.round(advance) / 256;
            if (!(width > 0 && Number.isFinite(width))) {
                return false;
            }
            request.fulfill(width);
        }
    }
    return true;
}
