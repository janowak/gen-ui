import { VIEW_PARTS_ELEMENT, ViewSpec, type ViewNode, type ViewPartTable } from "@app-mcp/format";
import { App } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { defineComponent } from "../define.js";
import { documentTheme } from "../mount.js";
import type { PartContext, PartDefinition } from "../part.js";
import { createRuntime } from "../runtime.js";

/**
 * The page behind `render_view`: one connection to the host, one theme, and the parts the model
 * placed. Each part is a custom element (`<am-name>`) with its own shadow root, so one part's styles
 * never reach another's; the theme's CSS variables are set on `<html>` and inherit into all of them.
 * Part modules load on first use, from the table the server wrote into the page.
 */

interface Loaded {
  part: PartDefinition;
  sheet?: CSSStyleSheet;
}

const table = JSON.parse(document.getElementById(VIEW_PARTS_ELEMENT)?.textContent || "{}") as ViewPartTable;
const NAME = /^[a-z][a-z0-9_]{1,40}$/;
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

function sheetOf(css: string): CSSStyleSheet {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  return sheet;
}

/** In every part's shadow root, under the part's own styles. */
const BASE = sheetOf(
  `:host{display:block;min-width:0}*,*::before,*::after{box-sizing:border-box}` +
    `.am-note{margin:0;padding:8px 12px;border-radius:8px;font-size:13px;white-space:pre-wrap;` +
    `color:var(--color-text-secondary,#737373);border:1px dashed var(--color-border-primary,#d4d4d4)}.am-note:empty{display:none}`,
);

const stage = document.getElementById("view")!;
const status = document.getElementById("status")!;

const app = new App({ name: "app-mcp-view", version: "0.1.0" });
const runtime = createRuntime(app, defineComponent({ name: "view", description: "A view composed of parts.", props: ViewSpec }), render);
const view = runtime.context;
const theme = documentTheme(app, runtime);

const loads = new Map<string, Loaded | Error | Promise<void>>();

async function fetchPart(entry: ViewPartTable[string]): Promise<Loaded> {
  const [module, css] = await Promise.all([
    import(/* @vite-ignore */ entry.js) as Promise<{ default?: PartDefinition }>,
    entry.css
      ? fetch(entry.css).then((response) => {
          if (!response.ok) throw new Error(`its styles answered ${response.status}`);
          return response.text();
        })
      : undefined,
  ]);
  const part = module.default;
  if (typeof part?.render !== "function" || !part.component) throw new Error("its module does not default-export definePart(...)");
  return { part, sheet: css === undefined ? undefined : sheetOf(css) };
}

/** The part once its module is in, an Error if it can't be, undefined while it loads (a render follows). */
function load(name: string): Loaded | Error | undefined {
  const entry = table[name];
  if (!entry) return new Error(`There is no part "${name}".`);
  const known = loads.get(name);
  if (known) return known instanceof Promise ? undefined : known;
  loads.set(
    name,
    fetchPart(entry)
      .then(
        (loaded) => void loads.set(name, loaded),
        (cause: unknown) => void loads.set(name, new Error(`Could not load the part "${name}": ${message(cause)}`)),
      )
      .then(render),
  );
  return undefined;
}

class PartElement extends HTMLElement {
  node: ViewNode = { component: "" };
  /** Where the part sits in the view, e.g. `2.0`: what keeps its saved state apart from other parts'. */
  path = "";
  private readonly root = document.createElement("div");
  private readonly note = document.createElement("p");
  private readonly shadow = this.attachShadow({ mode: "open" });
  private drawn: PartDefinition | undefined;
  private parsed: { key: string; props?: unknown; error?: string } | undefined;
  private readonly ctx = partContext(this);

  constructor() {
    super();
    this.note.className = "am-note";
    this.shadow.adoptedStyleSheets = [BASE];
    this.shadow.append(this.root, this.note);
  }

  disconnectedCallback() {
    this.drawn?.dispose?.(this.root);
    this.drawn = undefined;
  }

  draw(state: Loaded | Error | undefined) {
    if (state === undefined) return;
    if (state instanceof Error) return this.fail(state.message);
    if (this.drawn !== state.part) {
      this.drawn?.dispose?.(this.root);
      this.root.replaceChildren();
      this.shadow.adoptedStyleSheets = state.sheet ? [BASE, state.sheet] : [BASE];
      this.drawn = state.part;
      this.parsed = undefined;
    }
    if (view.status === "ready") {
      const key = JSON.stringify(this.node.props ?? {});
      if (this.parsed?.key !== key) {
        const result = state.part.component.props.safeParse(this.node.props ?? {});
        this.parsed = result.success
          ? { key, props: result.data }
          : { key, error: `Invalid props for ${this.node.component}:\n${z.prettifyError(result.error)}` };
      }
      if (this.parsed.error) return this.fail(this.parsed.error);
    }
    try {
      this.root.hidden = false;
      this.note.textContent = "";
      state.part.render(this.root, this.ctx as never);
    } catch (cause) {
      this.fail(`${this.node.component} failed to render: ${message(cause)}`);
    }
  }

  private fail(text: string) {
    this.root.hidden = true;
    this.note.textContent = text;
  }

  /** The part's validated props, once the view's are complete. */
  get props(): unknown {
    return view.status === "ready" ? this.parsed?.props : undefined;
  }
}

/** The view's context, narrowed to one part: its props, its children and its own corner of the saved state. */
function partContext(element: PartElement): PartContext<unknown, string> {
  return {
    get status() {
      return view.status;
    },
    get props() {
      return element.props;
    },
    get partial() {
      return element.node.props;
    },
    get error() {
      return view.error;
    },
    get theme() {
      return view.theme;
    },
    tools: view.tools,
    model: view.model,
    useState: (initial, key = "state") => view.useState(initial, `${element.path}:${key}`),
    get viewId() {
      return view.viewId;
    },
    display: view.display,
    app,
    get children() {
      return element.node.children?.length ?? 0;
    },
  };
}

function tagOf(name: string): string {
  const tag = `am-${name}`;
  if (!customElements.get(tag)) customElements.define(tag, class extends PartElement {});
  return tag;
}

/** Makes `parent`'s children the parts in `nodes`, keeping the elements whose part didn't change. */
function reconcile(parent: Element, nodes: ViewNode[] | undefined, path: string, slotted: boolean) {
  let count = 0;
  for (const node of nodes ?? []) {
    const name = node?.component;
    // While the model is still writing, the last part's name may be missing or cut off: wait for it.
    if (typeof name !== "string" || !NAME.test(name) || (!table[name] && view.status !== "ready")) break;
    const tag = tagOf(name);
    let element = parent.children[count] as PartElement | undefined;
    if (element?.localName !== tag) {
      const fresh = document.createElement(tag) as PartElement;
      if (element) element.replaceWith(fresh);
      else parent.append(fresh);
      element = fresh;
    }
    if (slotted) element.slot = String(count);
    element.node = node;
    element.path = `${path}${count}`;
    element.draw(load(name));
    reconcile(element, node.children, `${element.path}.`, true);
    count++;
  }
  while (parent.children.length > count) parent.lastElementChild!.remove();
}

function render() {
  theme();
  if (view.status === "error" || view.status === "cancelled") {
    stage.replaceChildren();
    status.textContent = view.status === "cancelled" ? "Cancelled." : (view.error ?? "Something went wrong.");
    return;
  }
  status.textContent = "";
  const spec = (view.props ?? view.partial) as { parts?: ViewNode[] } | undefined;
  reconcile(stage, Array.isArray(spec?.parts) ? spec.parts : [], "", false);
}

render();
app.connect().then(render, (cause: unknown) => runtime.fail(`Could not connect to the chat host: ${message(cause)}`));
