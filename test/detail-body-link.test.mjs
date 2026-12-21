/**
 * 详情视图（简述内容 / 附加内容）正文链接点击 —— 回归测试。
 *
 * 背景（用户反馈）：
 *   点附加内容里文本的链接「没有使用浏览器打开、都没反应」。
 *
 * 原因：正文由 markdown 渲染，链接一律 target="_blank"（showdown
 * openLinksInNewWindow）。主窗口是无装饰、置顶的翻译层窗口，WebView2 对该
 * 新窗口请求静默丢弃 —— 既不导航也不弹窗，看起来就是「点了没反应」。
 *
 * 契约（改这两处会失败，请先想清楚）：
 *   1. src/lib/detail-body-link.ts 的 resolveDetailBodyLink：外链 → external，
 *      页内锚点 → anchor，其余（空 / 相对路径 / javascript: 等）→ ignore；
 *   2. DetailView.vue 在正文容器（v-html 节点）上挂了 @click 委托，命中链接时
 *      preventDefault 并调用 openExternal（不再让 WebView 自己处理）。
 *
 * 用法: node test/detail-body-link.test.mjs
 */
import { readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { resolveDetailBodyLink } from "../src/lib/detail-body-link.ts";
import { md2html } from "../src/lib/util.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

let pass = 0;
let fail = 0;
const check = (name, cond, extra = "") => {
  if (cond) {
    pass++;
    console.log("PASS ", name);
  } else {
    fail++;
    console.log("FAIL ", name, extra ? ` — ${extra}` : "");
  }
};

/* ---------- 1. 外链：HTTP(S) / mailto / tel ---------- */
const http = resolveDetailBodyLink("https://example.com/a?b=1#frag");
check("https 链接 → external", http.kind === "external" && http.url === "https://example.com/a?b=1#frag", JSON.stringify(http));
check("http 链接 → external", resolveDetailBodyLink("http://example.com/").kind === "external");
check("协议大写也能识别", resolveDetailBodyLink("HTTPS://example.com/x").kind === "external");
check("mailto → external", resolveDetailBodyLink("mailto:a@b.com").kind === "external");
check("tel → external", resolveDetailBodyLink("tel:+8610000").kind === "external");
check("首尾空白被忽略", resolveDetailBodyLink("  https://example.com/x  ").kind === "external");
check(
  "anchor 指向页内 id（不用打开浏览器）",
  resolveDetailBodyLink("#ms-page-body").kind === "anchor" && resolveDetailBodyLink("#ms-page-body").id === "ms-page-body"
);

/* ---------- 2. 不该外开的形式 ---------- */
check("空地址 → ignore", resolveDetailBodyLink("").kind === "ignore");
check("null → ignore", resolveDetailBodyLink(null).kind === "ignore");
check("单 # → ignore", resolveDetailBodyLink("#").kind === "ignore");
check("javascript: → ignore", resolveDetailBodyLink("javascript:alert(1)").kind === "ignore");
check("data: → ignore", resolveDetailBodyLink("data:text/html,x").kind === "ignore");
check("相对路径 → ignore（保持 WebView 默认行为）", resolveDetailBodyLink("./other.md").kind === "ignore");
check("站内绝对路径 → ignore", resolveDetailBodyLink("/local/path").kind === "ignore");
check("file: 不在放行名单 → ignore", resolveDetailBodyLink("file:///C:/a.txt").kind === "ignore");

/* ---------- 3. 与 md2html 的真实输出对齐（链接确实带 target=_blank） ---------- */
const html = md2html("详见 [示例](https://example.com/x) 与 [跳转](#ms-page-body)");
const hrefs = [...html.matchAll(/<a\s+[^>]*href="([^"]+)"/g)].map((m) => m[1]);
check("markdown 渲染出的链接都能被解析出 href", hrefs.length === 2, JSON.stringify(hrefs));
check("渲染出的外链带 target=_blank（正是需要宿主接管的原因）", /<a\s+[^>]*target="_blank"/.test(html));
check(
  "渲染结果里的外链 → external",
  hrefs.filter((h) => resolveDetailBodyLink(h).kind === "external").length === 1,
  JSON.stringify(hrefs)
);

/* ---------- 4. DetailView 侧接线 ---------- */
const detailVue = read("src/windows/search/DetailView.vue");
check("DetailView 引入 resolveDetailBodyLink", /import\s*\{\s*resolveDetailBodyLink\s*\}/.test(detailVue));
check("DetailView 引入 openExternal", /import\s*\{\s*openExternal\s*\}/.test(detailVue));
check("DetailView 在正文容器上挂了点击委托", /<div[^>]*v-html="bodyHtml"[^>]*@click="onBodyClick"/.test(detailVue));
const textShowTag = (detailVue.match(/<div\b[^>]*\bid="text_show"[^>]*>/) || [""])[0];
check(
  "委托不挂在 #text_show 上（不拦截脚本/插件视图）",
  textShowTag.length > 0 && !/@click/.test(textShowTag),
  textShowTag
);
check("点击处理里先 preventDefault（不交给 WebView 导航）", /onBodyClick[\s\S]*?e\.preventDefault\(\)/.test(detailVue));
check("外链走 openExternal", /action\.kind\s*===\s*"external"[\s\S]*openExternal\(action\.url\)/.test(detailVue));
check("锚点在详情视图内部滚动（不导航窗口）", /action\.kind\s*!==\s*"anchor"[\s\S]*scrollIntoView/.test(detailVue));

const failed = fail;
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(failed ? 1 : 0);
