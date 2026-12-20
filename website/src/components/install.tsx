import Link from "next/link";
import { CLIENT_NAMES_CLAIMED, CLIENT_NAMES_VERIFIED, DATA_RESIDENCY, VERSION_MCP_SERVER } from "@/lib/claims";

export function Install(): React.ReactElement {
  return (
    <section className="relative py-32 lg:py-44" id="open-source">
      <div className="mx-auto max-w-7xl px-6 lg:px-8">
        <div className="mx-auto max-w-3xl text-center">
          <p className="text-[12px] font-semibold uppercase tracking-[0.2em] text-text-accent">
            Open Source — Free to Self-Host
          </p>
          <h2 className="mt-4 font-display text-4xl font-extrabold tracking-tight text-text-primary md:text-5xl lg:text-6xl">
            <span className="block">One command,</span>
            <span className="block text-gradient">a failure on screen.</span>
          </h2>
          <p className="mt-6 text-lg leading-relaxed text-text-secondary md:text-xl">
            <code className="font-mono text-[0.9em] text-text-primary">npx @iris-eval/mcp-server --demo</code>{" "}
            opens the dashboard on sample runs. Then add Iris to your own agent.
            Verified on every CI run in {CLIENT_NAMES_VERIFIED.join(", ")}; claimed for{" "}
            {CLIENT_NAMES_CLAIMED.length} more MCP clients from their own documentation —{" "}
            <Link href="/clients" className="font-semibold text-text-accent hover:underline">
              every row, with its source
            </Link>
            . Free, MIT-licensed. {DATA_RESIDENCY}
          </p>
        </div>

        <div className="mt-16 grid gap-8 lg:mt-20 lg:grid-cols-3">
          {/* MCP Config */}
          <div className="card-premium overflow-hidden">
            <div className="flex items-center gap-2 border-b border-border-subtle px-6 py-4">
              <span className="h-3 w-3 rounded-full bg-[#ff5f57]" />
              <span className="h-3 w-3 rounded-full bg-[#febc2e]" />
              <span className="h-3 w-3 rounded-full bg-[#28c840]" />
              <span className="ml-3 font-mono text-[12px] text-text-muted">
                claude_desktop_config.json
              </span>
            </div>
            <div className="p-6">
              <pre className="overflow-x-auto font-mono text-[13px] leading-[1.8]">
                <code>
                  <span className="text-text-muted">{"{"}</span>{"\n"}
                  {"  "}<span className="text-eval-pass">&quot;mcpServers&quot;</span><span className="text-text-muted">: {"{"}</span>{"\n"}
                  {"    "}<span className="text-eval-pass">&quot;iris-eval&quot;</span><span className="text-text-muted">: {"{"}</span>{"\n"}
                  {"      "}<span className="text-eval-pass">&quot;command&quot;</span><span className="text-text-muted">: </span><span className="text-text-accent">&quot;npx&quot;</span><span className="text-text-muted">,</span>{"\n"}
                  {"      "}<span className="text-eval-pass">&quot;args&quot;</span><span className="text-text-muted">: [</span><span className="text-text-accent">&quot;-y&quot;</span><span className="text-text-muted">, </span><span className="text-text-accent">&quot;@iris-eval/mcp-server&quot;</span><span className="text-text-muted">]</span>{"\n"}
                  {"    "}<span className="text-text-muted">{"}"}</span>{"\n"}
                  {"  "}<span className="text-text-muted">{"}"}</span>{"\n"}
                  <span className="text-text-muted">{"}"}</span>
                </code>
              </pre>
            </div>
          </div>

          {/* Terminal */}
          <div className="card-premium overflow-hidden">
            <div className="flex items-center gap-2 border-b border-border-subtle px-6 py-4">
              <span className="h-3 w-3 rounded-full bg-[#ff5f57]" />
              <span className="h-3 w-3 rounded-full bg-[#febc2e]" />
              <span className="h-3 w-3 rounded-full bg-[#28c840]" />
              <span className="ml-3 font-mono text-[12px] text-text-muted">
                Terminal
              </span>
            </div>
            <div className="p-6">
              <pre className="overflow-x-auto font-mono text-[13px] leading-[2.2]">
                <code>
                  <span className="text-text-muted">$ </span><span className="text-text-primary">npx @iris-eval/mcp-server --self-test</span>{"\n"}
                  <span className="text-eval-pass">✓ PASS — this install works</span>{"\n"}
                  <span className="text-text-muted">$ </span><span className="text-text-primary">npx -y @iris-eval/mcp-server install claude-desktop</span>{"\n"}
                  <span className="text-text-secondary">Added iris-eval in the Claude Desktop config: npx -y @iris-eval/mcp-server@{VERSION_MCP_SERVER}</span>{"\n"}
                  <span className="text-text-muted">$ </span><span className="text-text-primary">npm install -g @iris-eval/mcp-server</span>{"\n"}
                  <span className="text-text-muted">$ </span><span className="text-text-primary">iris-eval --dashboard</span>{"\n"}
                  <span className="text-text-secondary">Dashboard available at http://localhost:6920</span>
                </code>
              </pre>
            </div>
          </div>

          {/* Cursor one-click install */}
          <div className="card-premium overflow-hidden">
            <div className="flex items-center gap-2 border-b border-border-subtle px-6 py-4">
              <span className="h-3 w-3 rounded-full bg-[#ff5f57]" />
              <span className="h-3 w-3 rounded-full bg-[#febc2e]" />
              <span className="h-3 w-3 rounded-full bg-[#28c840]" />
              <span className="ml-3 font-mono text-[12px] text-text-muted">
                Cursor
              </span>
            </div>
            <div className="flex flex-col items-center justify-center gap-5 p-6">
              <a
                href="cursor://anysphere.cursor-deeplink/mcp/install?name=iris-eval&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBpcmlzLWV2YWwvbWNwLXNlcnZlciJdLCJlbnYiOnsiSVJJU19MT0dfTEVWRUwiOiJpbmZvIn19"
                className="transition-opacity hover:opacity-80"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src="https://cursor.com/deeplink/mcp-install-dark.svg"
                  alt="Install Iris in Cursor"
                  height={40}
                  className="h-10"
                />
              </a>
              <p className="text-center text-[13px] leading-relaxed text-text-muted">
                One-click install for Cursor IDE.
                <br />
                No config file needed.
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
