export { getPreset } from "./presets.ts";
export { renderSegment, sanitizeInlineText } from "./segments.ts";
export {
  DEFAULT_STATUS_BG,
  EMPTY_END_CAPS,
  getSeparator,
  RESET,
  type SeparatorDef,
  STATUS_BG_AS_FG,
  STATUS_SEPARATOR_FG,
  sessionAccentAnsi,
  TRANSPARENT_BG,
} from "./theme.ts";
export type {
  GitState,
  PresetDef,
  SegmentContext,
  StatusLineSegmentId,
  StatusLineSegmentOptions,
  StatusLineSeparatorStyle,
  StatusLineSettings,
  UsageStats,
} from "./types.ts";
