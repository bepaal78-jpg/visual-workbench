/** Does an edit of this file change what the user sees? Only then the AI pointer/pill is shown. */

const UI_EXT =
  /\.(tsx|jsx|vue|svelte|astro|html?|css|scss|sass|less|styl|pcss|postcss|mdx|svg|png|jpe?g|webp|avif|gif|php|erb|twig|hbs|handlebars|ejs|pug|liquid|njk|cshtml|razor|kt|dart|swift|xaml|qml|axaml)$/;
const SCRIPT_EXT = /\.(ts|js|mjs)$/;
const UI_DIR =
  /(^|\/)(components?|pages?|views?|screens?|ui|widgets?|layouts?|sections?|templates?|styles?|theme|renderer|frontend|public|static|www|client)\//;
const NOT_UI_DIR =
  /(^|\/)(node_modules|dist|build|out|\.git|\.next|\.nuxt|\.svelte-kit|coverage|__tests__|__mocks__|tests?|e2e|spec|server|backend|api|db|database|migrations?|scripts?|cli|bin|workers?|functions|\.github|\.vscode)\//;
const NOT_UI_NAME = /(\.d\.ts|\.(test|spec|stories|config|setup)\.[a-z]+|(^|\/)(route|middleware|vite\.config|next\.config)\.[a-z]+|\.server\.[a-z]+)$/;

/** `file` may be absolute or relative; with `root` only the part inside the project is judged. */
export function isUiFile(file: string | null | undefined, root?: string | null): boolean {
  if (!file) return false;
  let f = file.replace(/\\/g, '/');
  if (root) {
    const r = root.replace(/\\/g, '/').replace(/\/+$/, '');
    if (r && f.toLowerCase().startsWith(r.toLowerCase() + '/')) f = f.slice(r.length + 1);
  }
  f = f.toLowerCase();
  // An unknown absolute prefix ("/srv/api/shop/src/App.tsx") must not decide: judge from the first src/app folder on.
  if (/^(\/|[a-z]:\/)/.test(f)) f = f.slice(Math.max(0, f.search(/\/(src|app|packages|apps|res|lib)\//)));
  if (NOT_UI_NAME.test(f) || NOT_UI_DIR.test(f)) return false;
  if (UI_EXT.test(f)) return true;
  if (/(^|\/)res\/.*\.xml$/.test(f)) return true;
  if (!SCRIPT_EXT.test(f)) return false;
  // Plain scripts: .js of simple sites counts, .ts only inside a UI folder.
  return UI_DIR.test(f) || (/\.m?js$/.test(f) && !/(^|\/)(lib|utils?|server|index\.mjs)/.test(f));
}
