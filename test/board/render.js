import { readFile, writeFile } from "node:fs/promises";
import { transform } from "@astrojs/compiler-rs";
import { experimental_AstroContainer } from "astro/container";

// Compile once, then render each option in its own document so SVG IDs and
// responsive styles in the real storefront component stay independent.
export async function renderOptions(pair) {
  const { layout } = pair;
  const file = "runs/template/starter/src/features/store-shell/blocks/HomeOpener.astro";
  const { css, code } = await transform(await readFile(file, "utf8"), {
    filename: "HomeOpener.astro", internalURL: "astro/compiler-runtime", resolvePath: path => path,
  });
  const module = `runs/BoardOpener-${process.pid}.mjs`;
  await writeFile(module, code.replace(/^import "HomeOpener\.astro\?astro&type=style.*$/gm, ""));
  const { default: HomeOpener } = await import(`../../${module}`);
  const astro = await experimental_AstroContainer.create();
  const matches = layout.filter(block => block._key === pair.block);
  if (matches.length !== 1 || matches[0]._type !== "home_opener" || matches[0]._version !== 1) {
    throw new Error("Expected one keyed Home opener");
  }
  const index = layout.indexOf(matches[0]);
  const previews = {};
  for (const { id, headline } of pair.options) {
    const value = { ...layout[index], headline };
    const html = await astro.renderToString(HomeOpener, { props: { index, value } });
    previews[id] = `<!doctype html><html lang="en"><style>
      body { margin:0 24px; color:#192b34; font-family:system-ui;
        --store-accent:#a43d1a; --store-ink:#192b34; --store-surface:#fff; --store-bg:#fcfbf6;
        --store-surface-subtle:#ffefdb; --store-ink-border:#222e39; --store-radius-card:14px;
        --store-shadow:#222e39; --store-muted:#46515c; --font-mono:monospace;
        --dinkus-action-background:#252f39; --dinkus-action-color:white }
      ${css.join("\n")}
      [data-home-opener] { margin-top:0 }
    </style>${html}</html>`;
  }
  return previews;
}
