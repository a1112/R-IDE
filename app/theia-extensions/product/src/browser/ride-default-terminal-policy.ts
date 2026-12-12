/********************************************************************************
 * Copyright (C) 2026 R-IDE contributors.
 *
 * SPDX-License-Identifier: MIT
 ********************************************************************************/

export interface RideTerminalStartupFlags {
    readonly RIDE_DISABLE_DEFAULT_TERMINAL?: boolean;
    readonly RIDE_TAURI?: boolean;
}

export function shouldInitializeDefaultTerminal(
    flags: RideTerminalStartupFlags,
    isTauri: () => boolean
): boolean {
    return !flags.RIDE_DISABLE_DEFAULT_TERMINAL && !flags.RIDE_TAURI && !isTauri();
}
