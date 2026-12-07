import type { App } from "@modelcontextprotocol/ext-apps";
import { ExternalLinkIcon, ImageIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useView } from "@/runtime/useView";
import { Copyable, pending, useWorkspaceState, type Role } from "./shared";

interface State {
  role: Role;
  workspace: { id: string; name: string; slug: string };
  /** How hosts list the end-user MCP. */
  title: string;
  iconUrl: string | null;
  public: boolean;
  /** The end-user MCP address of each environment. */
  connectors: { environment: string; url: string }[];
  /** `tokens` for admins only. */
  counts: { members: number; invites: number; components: number; tokens?: number };
}

const isState = (value: unknown): value is State =>
  Boolean(value && typeof value === "object" && "counts" in value && Array.isArray((value as State).connectors));

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex flex-col rounded-lg border px-3 py-2">
      <span className="text-lg font-semibold tabular-nums">{value}</span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  );
}

type Connector = State["connectors"][number];

/** The server's name in a client's config: the slug, plus the environment outside prod. */
const serverName = (slug: string, environment: string) => (environment === "prod" ? slug : `${slug}-${environment}`);

const cursorLink = (name: string, url: string) =>
  `https://cursor.com/en/install-mcp?name=${encodeURIComponent(name)}&config=${encodeURIComponent(btoa(JSON.stringify({ url })))}`;

const vscodeLink = (name: string, url: string) =>
  `https://vscode.dev/redirect/mcp/install?name=${encodeURIComponent(name)}&config=${encodeURIComponent(JSON.stringify({ type: "http", url }))}`;

function open(app: App | null, url: string) {
  if (app) void app.openLink({ url }).catch(() => window.open(url, "_blank", "noopener"));
  else window.open(url, "_blank", "noopener");
}

/** One line per environment, labelled only when there is more than one. */
function PerEnvironment({ connectors, children }: { connectors: Connector[]; children: (c: Connector) => ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      {connectors.map((c) => (
        <div key={c.environment} className="flex items-center gap-2">
          {connectors.length > 1 && (
            <Badge variant="outline" className="w-20 justify-center">
              {c.environment}
            </Badge>
          )}
          <div className="min-w-0 flex-1">{children(c)}</div>
        </div>
      ))}
    </div>
  );
}

/** How to add the end-user MCP in each kind of client, all built from the same addresses. */
function InstallTabs({ app, slug, connectors }: { app: App | null; slug: string; connectors: Connector[] }) {
  return (
    <Tabs defaultValue="claude">
      <TabsList>
        <TabsTrigger value="claude">Claude / ChatGPT</TabsTrigger>
        <TabsTrigger value="claude-code">Claude Code</TabsTrigger>
        <TabsTrigger value="editors">Cursor / VS Code</TabsTrigger>
        <TabsTrigger value="other">Other</TabsTrigger>
      </TabsList>
      <TabsContent value="claude" className="text-muted-foreground">
        In Claude: Settings → Connectors → Add custom connector. In ChatGPT: Settings → Apps → Create (developer mode). Paste the address
        above.
      </TabsContent>
      <TabsContent value="claude-code">
        <PerEnvironment connectors={connectors}>
          {(c) => (
            <Copyable
              value={`claude mcp add --transport http ${serverName(slug, c.environment)} ${c.url}`}
              label={`Claude Code command for ${c.environment}`}
            />
          )}
        </PerEnvironment>
      </TabsContent>
      <TabsContent value="editors">
        <PerEnvironment connectors={connectors}>
          {(c) => {
            const name = serverName(slug, c.environment);
            return (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => open(app, cursorLink(name, c.url))}>
                  <ExternalLinkIcon />
                  Add to Cursor
                </Button>
                <Button size="sm" variant="outline" onClick={() => open(app, vscodeLink(name, c.url))}>
                  <ExternalLinkIcon />
                  Add to VS Code
                </Button>
              </div>
            );
          }}
        </PerEnvironment>
      </TabsContent>
      <TabsContent value="other">
        <PerEnvironment connectors={connectors}>
          {(c) => <Copyable value={`npx add-mcp ${c.url}`} label={`Install command for ${c.environment}`} />}
        </PerEnvironment>
      </TabsContent>
    </Tabs>
  );
}

/** The workspace at a glance. Read-only: people, tokens and the connector have their own views and tools. */
export function WorkspaceView() {
  const view = useView("workspace");
  const [state] = useWorkspaceState(view, isState);
  const waiting = pending(view, state);
  if (waiting || !state) return waiting;

  const { members, invites, components, tokens } = state.counts;
  return (
    <Card>
      <CardHeader className="flex flex-row items-center gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-muted">
          {state.iconUrl ? (
            <img src={state.iconUrl} alt="" className="size-full object-contain" />
          ) : (
            <ImageIcon className="size-4 text-muted-foreground" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <CardTitle className="truncate">{state.workspace.name}</CardTitle>
          {state.title !== state.workspace.name && <CardDescription className="truncate">Hosts list it as {state.title}</CardDescription>}
        </div>
        <Badge variant={state.public ? "default" : "secondary"}>{state.public ? "public" : "private"}</Badge>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Stat label={members === 1 ? "person" : "people"} value={members} />
          <Stat label={invites === 1 ? "invite" : "invites"} value={invites} />
          <Stat label={components === 1 ? "component" : "components"} value={components} />
          {tokens !== undefined && <Stat label={tokens === 1 ? "token" : "tokens"} value={tokens} />}
        </div>
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">End-user MCP</h3>
          <p className="text-sm text-muted-foreground">
            {state.public
              ? "Anyone with an address can add it as a connector. Your own server uses it with a server token."
              : "Private: only your own server can use it, with a server token (@app-mcp/sdk)."}
          </p>
          {state.connectors.map((c) => (
            <div key={c.environment} className="flex items-center gap-2">
              <Badge variant="outline" className="w-20 justify-center">
                {c.environment}
              </Badge>
              <div className="min-w-0 flex-1">
                <Copyable value={c.url} label={`${c.environment} address`} />
              </div>
            </div>
          ))}
          {state.public && <InstallTabs app={view.app} slug={state.workspace.slug} connectors={state.connectors} />}
        </section>
      </CardContent>
    </Card>
  );
}
