interface RuleFields {
  id: string;
  name: string;
  pattern: string;
  selector: string;
  text: string;
  baseDepth: number;
  closeRelated: boolean;
  enabled: boolean;
}
export const timeUnits = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };
export type InactiveRule = RuleFields & {
  type: "inactive";
  allSites: boolean;
  amount: number;
  unit: keyof typeof timeUnits;
};
export type Rule = (RuleFields & { type: "close" | "keepDuplicates" }) | InactiveRule;
export type RuleType = Rule["type"];
export interface Settings { enabled: boolean; closeDuplicates: boolean; rules: Rule[] }
export const defaults: Settings = { enabled: true, closeDuplicates: true, rules: [] };
export type CloseType = "finished" | "duplicate" | "inactive";
// Never add URLs, titles or page text: users are told the record has none.
export type RecordEntry = { time: number } & (
  { type: CloseType; ruleId?: string; failed?: true } | { type: "invalidSettings" });
export const recordLimit = 200;
export function addEntry(record: RecordEntry[], entry: RecordEntry): RecordEntry[] {
  // Sweeps retry failures every 30 seconds; list a repeated problem once so it can't push out closes.
  const problem = (e: RecordEntry) => e.type === "invalidSettings" ? e.type : e.failed && `${e.type}|${e.ruleId ?? ""}`;
  const last = record.at(-1);
  if (last && problem(entry) && problem(last) === problem(entry)) return record;
  return [...record, entry].slice(-recordLimit);
}
export function normalizedText(text: string): string { return text.replace(/\s+/g, " ").trim(); }

export function pageUrl(raw: string): URL {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("Use an HTTP or HTTPS page URL without credentials.");
  return url;
}
export function patternParts(pattern: string): { origin: string; path: string } {
  const match = /^(https?:\/\/[^/?#*]+)(\/[^?#]*)$/.exec(pattern);
  if (!match) throw new Error("Use an exact site and a path pattern, e.g. https://example.com/**");
  const url = pageUrl(match[1]);
  return { origin: url.origin, path: match[2] };
}
export function hostPermission(pattern: string): string {
  const url = new URL(patternParts(pattern).origin);
  // Chrome match patterns cover all ports on the chosen host.
  return `${url.protocol}//${url.hostname}/*`;
}
export function matchesPattern(pattern: string, raw: string): boolean {
  try {
    const { origin, path } = patternParts(pattern);
    const url = pageUrl(raw);
    if (url.origin !== origin) return false;
    let source = "";
    for (let i = 0; i < path.length; i++) {
      if (path[i] === "*") {
        if (path[i + 1] === "*") { source += ".*"; i++; }
        else source += "[^/]*";
      } else source += path[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${source}$`).test(url.pathname);
  } catch { return false; }
}
export function pathSegments(raw: string): string[] {
  return pageUrl(raw).pathname.split("/").filter(Boolean);
}
export function groupUrl(raw: string, depth: number): string | null {
  try {
    const url = pageUrl(raw);
    const parts = pathSegments(raw);
    if (!Number.isInteger(depth) || depth < 0 || parts.length < depth) return null;
    return url.origin + (depth ? "/" + parts.slice(0, depth).join("/") : "/");
  } catch { return null; }
}
export function inGroup(raw: string, base: string): boolean {
  try {
    const url = pageUrl(raw);
    const root = pageUrl(base);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const prefix = root.pathname.replace(/\/+$/, "") || "/";
    return url.origin === root.origin && (path === prefix || (prefix === "/" ? true : path.startsWith(prefix + "/")));
  } catch { return false; }
}
export function matchesRule(rule: Rule, url: string): boolean {
  if (rule.type !== "inactive" || !rule.allSites) return matchesPattern(rule.pattern, url);
  // Only global inactivity rules extend beyond websites. Match Chrome's
  // New Tab page exactly, not arbitrary internal pages or about:blank.
  if (url === "chrome://newtab/") return true;
  try {
    if (url.startsWith("file:")) {
      const file = new URL(url);
      return !file.host && !file.pathname.startsWith("//");
    }
    pageUrl(url);
    return true;
  } catch { return false; }
}

// Chrome's lastAccessed marks selection, not deselection. Record when we first
// see a tab in the background, and discard that time if it was selected since.
export function trackInactivity(since: Record<number, number>, tabs: Pick<chrome.tabs.Tab, "id" | "active" | "lastAccessed">[], now: number): boolean {
  let changed = false;
  for (const { id, active, lastAccessed } of tabs) {
    if (!id) continue;
    if (active) {
      if (id in since) { delete since[id]; changed = true; }
    } else if (!(id in since) || (lastAccessed !== undefined && lastAccessed > since[id])) {
      since[id] = Math.max(now, Math.ceil(lastAccessed ?? 0));
      changed = true;
    }
  }
  return changed;
}

export function inactiveDue(rule: InactiveRule, url: string, since: number, now: number): boolean {
  return rule.enabled && now - since >= rule.amount * timeUnits[rule.unit] && matchesRule(rule, url);
}

export function durationText(amount: number, unit: string): string {
  return amount + " " + (amount === 1 ? unit.slice(0, -1) : unit);
}

export function validateRule(value: unknown): Rule {
  const r = value as Rule;
  if (!r || typeof r !== "object" || typeof r.id !== "string" || !r.id ||
      typeof r.name !== "string" || !r.name.trim() || r.name.length > 100 ||
      typeof r.pattern !== "string" || r.pattern.length > 2000 || typeof r.enabled !== "boolean")
    throw new Error("Complete the rule name and URL pattern.");
  if (r.type !== "inactive" || r.allSites !== true) patternParts(r.pattern);
  const basic = { id:r.id, name:r.name.trim(), pattern:r.pattern, enabled:r.enabled,
    selector:"", text:"", baseDepth:0, closeRelated:false };
  if (r.type === "inactive") {
    if (typeof r.allSites !== "boolean" || (r.allSites && r.pattern !== ""))
      throw new Error("Choose an inactivity scope or a URL pattern.");
    if (typeof r.unit !== "string" || !Object.hasOwn(timeUnits, r.unit) ||
        !Number.isSafeInteger(r.amount) || r.amount < 1 || !Number.isSafeInteger(r.amount * timeUnits[r.unit]))
      throw new Error("Enter a positive whole number of minutes, hours or days.");
    return { ...basic, type:"inactive", allSites:r.allSites, amount:r.amount, unit:r.unit };
  }
  if (r.type === "keepDuplicates") return { ...basic, type:"keepDuplicates" };
  // Rules saved before rule types existed are completion rules.
  if ((r.type !== undefined && r.type !== "close") ||
      typeof r.selector !== "string" || !r.selector.trim() || r.selector.length > 2000 ||
      typeof r.text !== "string" || r.text.length > 2000 ||
      !Number.isInteger(r.baseDepth) || r.baseDepth < 0 || r.baseDepth > 100 ||
      typeof r.closeRelated !== "boolean")
    throw new Error("Complete the rule name, URL pattern, and completion selector.");
  return { ...basic, type:"close", selector:r.selector, text:normalizedText(r.text),
    baseDepth:r.baseDepth, closeRelated:r.closeRelated };
}
