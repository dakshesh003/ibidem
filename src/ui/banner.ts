import { homedir } from "node:os";
import { APP_NAME, TAGLINE, VERSION } from "../constants.js";
import { type Style, padRightVisible, truncateVisible, visibleLength } from "./style.js";

export interface BannerInfo {
  model: string;
  profile?: string;
  baseUrl: string;
  apiKeyEnv?: string;
  apiKeySet: boolean;
  sessionId: string;
  cwd: string;
  permissions: { read: string; write: string; bash: string };
  sandbox: string;
  tools: string[];
  theme: string;
}

const GLYPHS: Record<string, string[]> = {
  I: ["▀█▀", " █ ", " █ ", " █ ", "▄█▄"],
  B: ["██████╗ ", "██╔══██╗", "██████╔╝", "██╔══██╗", "██████╔╝"],
  D: ["██████╗ ", "██╔══██╗", "██║  ██║", "██║  ██║", "██████╔╝"],
  E: ["███████╗", "██╔════╝", "█████╗  ", "██╔══╝  ", "███████╗"],
  M: ["███╗   ███╗", "████╗ ████║", "██╔████╔██║", "██║╚██╔╝██║", "██║ ╚═╝ ██║"],
};

function renderWordmark(name: string, st: Style): string[] {
  const chars = [...name.toUpperCase()];
  if (chars.some((c) => !GLYPHS[c])) {
    return [st.accent(st.bold(`§ ${name.toUpperCase()}`))];
  }
  const rows = [0, 1, 2, 3, 4].map((r) => chars.map((c) => GLYPHS[c]![r]!).join(" "));
  return rows.map((line, i) =>
    i < 2 ? st.accent(st.bold(line)) : i < 4 ? st.gold(line) : st.dim(line),
  );
}

function shortenPath(p: string): string {
  const home = homedir();
  if (home && p.startsWith(home)) return "~" + p.slice(home.length);
  return p;
}

function formatEndpoint(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    return `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
  } catch {
    return baseUrl;
  }
}

function isLocalEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

export function renderBanner(info: BannerInfo, st: Style, width = 80): string {
  const lines: string[] = [];
  const boxW = Math.max(38, Math.min(width, 94));
  const titleText = ` ${APP_NAME} v${VERSION} `;
  const subTag = boxW >= 72 ? `· ${truncateVisible(TAGLINE, boxW - titleText.length - 10)} ` : "";
  const titlePlainLen = visibleLength(titleText) + visibleLength(subTag);
  const topDashes = Math.max(2, boxW - 3 - titlePlainLen);

  const authValue =
    info.apiKeyEnv && !info.apiKeySet && !isLocalEndpoint(info.baseUrl)
      ? st.warn(`${info.apiKeyEnv} unset`)
      : info.apiKeyEnv && info.apiKeySet
        ? st.ok(`${info.apiKeyEnv} set`)
        : st.dim(info.apiKeyEnv ? `${info.apiKeyEnv} (local)` : "none");

  const endpointLine = st.text(formatEndpoint(info.baseUrl));

  if (boxW >= 84) {
    lines.push(...renderWordmark(APP_NAME, st));
    const innerW = boxW - 2;
    const leftW = Math.floor(innerW * 0.56);
    const rightW = innerW - leftW - 1;

    const top =
      st.border("╭─") +
      st.gold(st.bold(titleText)) +
      st.dim(subTag) +
      st.border(`${"─".repeat(topDashes)}╮`);
    const bottom = st.border(`╰${"─".repeat(leftW)}┴${"─".repeat(rightW)}╯`);

    const kv = (k: string, v: string, colW: number) => {
      const label = st.dim(padRightVisible(k, 10));
      const valMax = Math.max(8, colW - 13);
      return ` ${label} ${truncateVisible(v, valMax)}`;
    };

    const leftRows = [
      kv("Model", st.gold(st.bold(info.model)), leftW),
      kv("Profile", st.accent(info.profile ?? "default"), leftW),
      kv("Endpoint", endpointLine, leftW),
      kv("Auth", authValue, leftW),
      kv("Session", st.text(info.sessionId), leftW),
      kv("Workdir", st.text(shortenPath(info.cwd)), leftW),
      kv(
        "Policy",
        st.dim(
          `r:${info.permissions.read} w:${info.permissions.write} sh:${info.permissions.bash} · ${info.sandbox}`,
        ),
        leftW,
      ),
    ];

    const toolList = info.tools.length ? info.tools.join(", ") : "none";
    const rightRows = [
      ` ${st.accent(st.bold(`Tools (${info.tools.length})`))}`,
      `   ${truncateVisible(st.text(toolList), rightW - 4)}`,
      ` ${st.dim(`theme:${info.theme}`)}`,
      ` ${st.accent(st.bold("Commands"))}`,
      `   ${st.dim("/palette  /compact  /profile")}`,
      `   ${st.dim("/help     /model    /sessions")}`,
      `   ${st.dim("/tools    /config   /exit")}`,
    ];

    const rowCount = Math.max(leftRows.length, rightRows.length);
    lines.push(top);
    for (let i = 0; i < rowCount; i++) {
      const l = padRightVisible(leftRows[i] ?? "", leftW);
      const r = padRightVisible(rightRows[i] ?? "", rightW);
      lines.push(`${st.border("│")}${l}${st.border("│")}${r}${st.border("│")}`);
    }
    lines.push(bottom);
  } else {
    const innerW = boxW - 2;
    const top =
      st.border("╭─") +
      st.gold(st.bold(titleText)) +
      st.dim(subTag) +
      st.border(`${"─".repeat(topDashes)}╮`);
    const bottom = st.border(`╰${"─".repeat(innerW)}╯`);
    const row = (k: string, v: string) => {
      const body = ` ${st.dim(padRightVisible(k, 9))} ${truncateVisible(v, Math.max(8, innerW - 12))}`;
      return `${st.border("│")}${padRightVisible(body, innerW)}${st.border("│")}`;
    };

    lines.push(top);
    lines.push(row("Model", st.gold(st.bold(info.model))));
    if (info.profile) lines.push(row("Profile", st.accent(info.profile)));
    lines.push(row("Endpoint", endpointLine));
    lines.push(row("Auth", authValue));
    lines.push(row("Session", st.text(info.sessionId)));
    lines.push(row("Workdir", st.text(shortenPath(info.cwd))));
    lines.push(
      row(
        "Policy",
        st.dim(
          `r:${info.permissions.read} w:${info.permissions.write} sh:${info.permissions.bash} · ${info.sandbox}`,
        ),
      ),
    );
    lines.push(row("Tools", st.text(info.tools.join(", ") || "none")));
    lines.push(row("Help", st.dim("/help · /model · /sessions · /clear · /exit")));
    lines.push(bottom);
  }

  return lines.join("\n");
}
