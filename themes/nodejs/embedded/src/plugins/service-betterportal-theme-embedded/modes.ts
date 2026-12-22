import type { BetterPortalThemeConfig } from "@betterportal/framework";

export type ThemeMode = BetterPortalThemeConfig["mode"];

export function mode(value: unknown): ThemeMode | undefined {
  return value === "light" || value === "dark" || value === "system" ? value : undefined;
}

// Only host mode reads the enclosing site's settings. An unrelated theme
// name (e.g. "brand") must not hide a valid value further up the tree.
export function siteMode(el: HTMLElement): ThemeMode | undefined {
  const setting = el.dataset.bpTheme;
  const parse = (value: string | null | undefined) => value === "auto" ? "system" : mode(value);
  if (setting !== "host") return parse(setting);
  for (let node: Element | null = el; node; node = node.parentElement) {
    const found = parse(node.getAttribute("data-bs-theme")) ?? parse(node.getAttribute("data-theme"));
    if (found) return found;
  }
  return undefined;
}
