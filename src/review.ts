import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Keep pasted control sequences and bidi overrides out of the terminal.
export function clean(text: string) {
  return text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function preview(name: string, input: Record<string, unknown>) {
  const lines = (text: string) => text.split("\n").map(clean).join("\n");
  if (name === "bash" && typeof input.command === "string") {
    const { command, ...options } = input;
    return lines(command) + (Object.keys(options).length ? "\n" + clean(JSON.stringify(options)) : "");
  }
  if (name === "write" && typeof input.path === "string" && typeof input.content === "string") {
    const { path, content, ...options } = input;
    if (!Object.keys(options).length)
      return clean(path) + " · " + Buffer.byteLength(content) + " bytes\n\n" + lines(content);
  }
  return lines(JSON.stringify(input, null, 2));
}

export function approve(ctx: ExtensionContext, name: string, body: string, warning?: string) {
  let title = "Allow " + clean(name) + " once?";
  // Keep the existing prompt and serialized arguments for RPC clients.
  if (ctx.mode !== "tui") {
    if (name === "bash") title = "Allow the entire bash command once?";
    return ctx.ui.confirm(title, clean(body), { timeout: 60_000, signal: ctx.signal });
  }
  if (name === "bash" && !warning) title = "Run in sandbox?";
  const text = preview(name, JSON.parse(body));
  return review(ctx, title, warning ? warning + "\n" + text : text, true);
}

// Long details and approvals share a viewport. Keep the action line visible
// even when the terminal shrinks, and never approve a partially displayed page.
export async function review(ctx: ExtensionContext, title: string, body: string, approval = false) {
  const { matchesKey, truncateToWidth, wrapTextWithAnsi } = await import("@earendil-works/pi-tui");
  const signal = ctx.signal;
  if (approval && signal?.aborted) return false;
  const columns = Math.max(1, (process.stdout.columns || 80) - 6);
  if (approval && wrapTextWithAnsi(title + "\n" + body, columns).length <= (process.stdout.rows || 24) - 16)
    return ctx.ui.confirm(title, body, { timeout: 60_000, signal });

  return ctx.ui.custom<boolean>((tui, theme, _keys, done) => {
    let offset = 0, height = 1, width = 0;
    let lines: string[] = [];
    let canApprove = false;
    const deadline = Date.now() + 60_000;
    const close = () => done(false);
    const tick = approval ? setInterval(() => {
      if (Date.now() >= deadline) close();
      else tui.requestRender();
    }, 1000) : undefined;
    if (approval) signal?.addEventListener("abort", close, { once: true });
    return {
      invalidate() {},
      dispose() {
        clearInterval(tick);
        signal?.removeEventListener("abort", close);
      },
      render(cols) {
        if (width !== cols) {
          width = cols;
          lines = wrapTextWithAnsi(body, Math.max(1, width - 2));
          offset = 0;
        }
        height = Math.max(1, tui.terminal.rows - 6);
        offset = Math.min(offset, Math.max(0, lines.length - height));
        const last = Math.min(lines.length, offset + height);
        canApprove = approval && last === lines.length && width >= 40 && tui.terminal.rows >= 8;
        const next = canApprove ? "Y allow once" : last < lines.length ? "Space next" : "Enlarge window";
        const action = approval ? next + " · Esc reject" : "Esc close";
        const position = lines.length > height ? " · " + (offset + 1) + "–" + last + "/" + lines.length : "";
        const time = approval ? " · " + Math.ceil((deadline - Date.now()) / 1000) + "s" : "";
        return [
          theme.fg(approval ? "warning" : "accent", truncateToWidth(" " + title + time, width)),
          ...lines.slice(offset, last).map((line) => " " + line),
          theme.fg("accent", truncateToWidth(" " + action + (position ? " · ↑↓ PgUp/PgDn" + position : ""), width)),
        ];
      },
      handleInput(data) {
        if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q" || data === "n") return close();
        if (canApprove && (data === "y" || data === "Y")) return done(Date.now() < deadline && !signal?.aborted);
        if (matchesKey(data, "down")) offset++;
        else if (matchesKey(data, "up")) offset--;
        else if (matchesKey(data, "pageDown") || data === " ") offset += height;
        else if (matchesKey(data, "pageUp")) offset -= height;
        else return;
        offset = Math.max(0, offset);
        canApprove = false;
        tui.requestRender();
      },
    };
  }, {
    overlay: true,
    overlayOptions: { width: "100%" },
    blocked: approval ? { kind: "permission", message: title } : undefined,
  });
}
