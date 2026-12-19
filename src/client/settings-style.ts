export const settingsStyle = `
.dr-settings {
  --dr-line: var(--dsw-alias-border-l3, #8884);
  --dr-muted: var(--dsw-alias-label-secondary, #727780);
  --dr-accent: var(--dsw-alias-brand-primary, #4167d9);
  --dr-hover: var(--dsw-alias-interactive-bg-hover, #8882);
  container-type: inline-size;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 14px;
  line-height: 1.55;
  border: 1px solid var(--dr-line);
  border-radius: var(--dsw-radius-xl, 14px);
  padding: 16px clamp(12px, 3vw, 24px);
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
}
.dr-settings header, .dr-settings footer, .dr-settings .dr-row, .dr-settings .dr-label, .dr-settings .dr-value {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dr-settings header, .dr-settings footer, .dr-settings .dr-row {
  justify-content: space-between;
  flex-wrap: wrap;
}
.dr-settings strong { font-size: 16px; font-weight: 600; }
.dr-settings h3, .dr-settings summary {
  font: inherit;
  font-weight: 600;
  margin: 10px 0 4px;
  border-top: 1px solid var(--dr-line);
  padding: 13px 0 4px;
}
.dr-settings summary { cursor: pointer; user-select: none; }
.dr-settings summary::marker { color: var(--dr-muted); }
.dr-settings .dr-row { padding: 6px 0; }
.dr-settings .dr-label { min-width: 0; gap: 3px; flex: 1 1 130px; }
.dr-settings .dr-value { margin-left: auto; color: var(--dr-muted); font-size: 13px; }
.dr-settings .dr-value span { width: 48px; }
.dr-settings .dr-value input {
  font: inherit;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 14px;
  font-variant-numeric: tabular-nums;
  text-align: right;
  background: transparent;
  width: 96px;
  height: 32px;
  border: 1px solid var(--dr-line);
  border-radius: 7px;
  padding: 4px 6px;
  box-sizing: border-box;
}
.dr-settings button {
  cursor: pointer;
  font: inherit;
  font-size: 13px;
  color: inherit;
  background: transparent;
  padding: 6px 12px;
  border: 0;
  border-radius: 8px;
}
.dr-settings button:not(:disabled):hover { background: var(--dr-hover); }
.dr-settings button:disabled, .dr-settings input:disabled { opacity: .48; cursor: default; }
.dr-settings :is(button, input, summary):focus-visible { outline: 2px solid var(--dr-accent); outline-offset: 2px; }
.dr-settings header button { color: var(--dr-muted); margin-right: -8px; }
.dr-settings button.dr-info {
  flex: none;
  padding: 4px;
  display: inline-flex;
  color: var(--dr-muted);
  border-radius: 50%;
}
.dr-settings button.dr-info[aria-expanded=true] { color: var(--dr-accent); background: var(--dr-hover); }
.dr-settings .dr-help {
  position: fixed;
  inset: auto;
  box-sizing: border-box;
  margin: 0;
  width: min(310px, calc(100vw - 24px));
  max-height: calc(100dvh - 24px);
  overflow: auto;
  font: inherit;
  font-size: 13px;
  line-height: 1.6;
  white-space: normal;
  padding: 12px 14px;
  border: 1px solid var(--dr-line);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-3, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  box-shadow: var(--dsw-elevation-prominent, 0 4px 18px #0002);
  z-index: 10;
}
.dr-settings button[role=switch] {
  width: 36px;
  height: 21px;
  padding: 3px;
  border-radius: 12px;
  background: var(--dsw-alias-label-tertiary, #979ba6);
  color: white;
}
.dr-settings button[role=switch]::before {
  content: "";
  display: block;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: currentColor;
  box-shadow: 0 1px 3px #0002;
}
.dr-settings button[role=switch]:not(:disabled):hover { background: var(--dr-muted); }
.dr-settings button[role=switch][aria-checked=true], .dr-settings button.dr-save {
  background: var(--dr-accent);
  color: var(--dsw-alias-label-primary-inverted, white);
}
.dr-settings button[role=switch][aria-checked=true]::before { transform: translateX(15px); }
.dr-settings button[role=switch][aria-checked=true]:not(:disabled):hover, .dr-settings button.dr-save:not(:disabled):hover {
  background: var(--dr-accent);
  filter: brightness(1.08);
}
.dr-settings .dr-error, .dr-settings .dr-value input[aria-invalid=true] {
  color: var(--dsw-alias-state-error-primary, #c3423d);
  border-color: currentColor;
}
.dr-settings .dr-warning { color: var(--dsw-alias-state-warn-label, #a56813); }
.dr-settings .dr-row [role=status] { flex-basis: 100%; font-size: 13px; text-align: end; }
.dr-settings footer { justify-content: flex-end; border-top: 1px solid var(--dr-line); padding-top: 14px; margin-top: 12px; }
.dr-settings footer span { margin-right: auto; font-size: 13px; }
.dr-settings footer button:not(.dr-save) { border: 1px solid var(--dr-line); }
@container (max-width: 380px) {
  .dr-settings .dr-label { flex-basis: 100px; }
  .dr-settings .dr-value input { width: 78px; }
  .dr-settings .dr-value span { width: auto; }
  .dr-settings .dr-row [role=status] { text-align: start; }
  .dr-settings footer button { padding: 6px 8px; }
}
`;
