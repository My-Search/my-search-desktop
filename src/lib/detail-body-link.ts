/**
 * 详情视图（简述内容 / 附加内容）正文里的链接点击 —— 纯逻辑。
 *
 * 为什么需要：正文由 `v-html` 渲染 markdown，链接一律带 `target="_blank"`
 * （见 util.ts 的 showdown 配置）。而主窗口是**无装饰、永远置顶**的翻译层窗口，
 * WebView2 对 `target="_blank"` 的处理是「静默不导航、不弹窗」——点击既不
 * 打开浏览器、也不报错，表现为「点链接没反应」。
 *
 * 因此正文里的链接统一在宿主侧接管（只作用于简述/附加内容的正文容器，
 * 不干预脚本视图 / 插件视图自己的 DOM 交互）：
 *   - 外链（http(s) / mailto / tel）→ `openExternal` 交给系统默认浏览器；
 *   - 页内锚点（`#xxx`）→ 在详情视图内部滚动定位；
 *   - 其余（相对路径 / 空地址 / javascript: 等）→ `ignore`。
 *
 * **无论哪种，调用方都应先 `preventDefault()`**：`ignore` 只是「不额外处理」，
 * 不是「放行 WebView」——让翻译层窗口去导航会把它变成一个残缺的网页窗口。
 * 落地的点击委托见 DetailView.vue 的 `onBodyClick`。
 */

/** 详情正文里链接的点击目标分类 */
export type DetailBodyLinkAction =
  /** 交给系统默认程序打开（浏览器 / 邮件客户端等） */
  | { kind: "external"; url: string }
  /** 详情视图内部锚点：滚动定位到对应元素 */
  | { kind: "anchor"; id: string }
  /** 不额外处理（相对路径 / 空地址 / 说明性协议等），但仍拦下 WebView 导航 */
  | { kind: "ignore" };

/** 说明性协议：绝对不该交给系统打开的（浏览器地址栏里粘进这些也是空操作） */
const EXPLANATORY_PROTOCOLS = new Set(["javascript:", "vbscript:", "about:", "blob:"]);

/** 可交给系统默认程序打开的协议（HTTP(S) 之外只放行这两类常见内联链接） */
const EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

/**
 * 解析正文链接的点击目标。
 *
 * @param href 链接的**原始属性值**（`getAttribute("href")`，保留相对形式）
 * @returns 处理方式；地址为空 / 相对路径 / 说明性协议 → `ignore`
 */
export function resolveDetailBodyLink(href: string | null | undefined): DetailBodyLinkAction {
  const raw = String(href ?? "").trim();
  if (!raw) return { kind: "ignore" };
  // 页内锚点：showdown 生成的标题带 id，两者能自然对上
  if (raw.startsWith("#")) {
    const id = raw.slice(1).trim();
    return id ? { kind: "anchor", id } : { kind: "ignore" };
  }
  let url: URL;
  try {
    // 带 base 解析：`mailto:` / `tel:` 这类无 `//` 的协议也能正确取到 protocol
    url = new URL(raw, "https://detail.invalid/");
  } catch {
    return { kind: "ignore" };
  }
  const protocol = url.protocol.toLowerCase();
  if (EXPLANATORY_PROTOCOLS.has(protocol)) return { kind: "ignore" };
  if (!EXTERNAL_PROTOCOLS.has(protocol)) return { kind: "ignore" };
  // 相对路径（解析后仍落在占位 base 上）不是外链：不打开浏览器，
  // 也照旧拦截，避免翻译层窗口被导航走
  if (url.hostname === "detail.invalid") return { kind: "ignore" };
  return { kind: "external", url: url.href };
}
