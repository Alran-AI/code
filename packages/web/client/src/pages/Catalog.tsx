import type { Catalog as CatalogData, Plugin, Providers } from '../../../src/shared/protocol.ts';
import { post, useResource } from '../lib/api.ts';
import { attempt, Button, Loaded, Page } from '../ui/components.tsx';

export function Catalog() {
  const catalog = useResource<CatalogData>('/api/catalog');
  const providers = useResource<Providers>('/api/providers');
  const plugins = useResource<Plugin[]>('/api/plugins');
  return (
    <Page title="Models & plugins">
      <section className="card">
        <h2>Models</h2>
        <Loaded resource={catalog}>
          {(data) => (
            <>
              <label className="inline">
                Permission mode
                <select
                  value={data.permissionMode ?? ''}
                  onChange={(event) =>
                    attempt(async () => {
                      await post('/api/catalog/permission-mode', { mode: event.target.value });
                      catalog.reload();
                    })
                  }
                >
                  <option value="default">Ask</option>
                  <option value="auto">Auto</option>
                  <option value="bypassPermissions">Full access</option>
                </select>
              </label>
              <ul className="rows">
                {data.models.map((model) => (
                  <li key={model.value}>
                    <span className="rows__main">
                      {model.name}
                      <small>
                        {model.providerId.replace(/^custom_provider:/u, '')} / {model.modelId}
                      </small>
                    </span>
                    {model.selected ? (
                      <span className="badge badge--checked">default</span>
                    ) : (
                      <Button
                        onClick={() =>
                          attempt(async () => {
                            await post('/api/catalog/model', { providerId: model.providerId, modelId: model.modelId, ...(model.variant ? { variant: model.variant } : {}) });
                            catalog.reload();
                          })
                        }
                      >
                        Use as default
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </Loaded>
      </section>
      <section className="card">
        <h2>Providers</h2>
        <Loaded resource={providers}>
          {(data) => (
            <ul className="rows">
              {data.providers.map((provider) => (
                <li key={provider.id}>
                  <span className="rows__main">
                    {provider.name}
                    <small>{provider.models.join(', ') || provider.kind}</small>
                  </span>
                  {provider.active && <span className="badge badge--checked">active</span>}
                </li>
              ))}
            </ul>
          )}
        </Loaded>
        <p className="hint">
          Add or remove providers with <code>alran provider</code> in a terminal, where keys are entered safely.
        </p>
      </section>
      <section className="card">
        <h2>Plugins</h2>
        <Loaded resource={plugins}>
          {(list) =>
            list.length === 0 ? (
              <p className="hint">
                No plugins are installed. Add one with <code>alran plugin add</code>.
              </p>
            ) : (
              <ul className="rows">
                {list.map((plugin) => (
                  <li key={plugin.id}>
                    <span className="rows__main">
                      {plugin.name}
                      <small>{plugin.description}</small>
                    </span>
                    <label className="toggle">
                      <input
                        type="checkbox"
                        checked={plugin.enabled}
                        onChange={(event) =>
                          attempt(async () => {
                            await post('/api/plugins', { id: plugin.id, enabled: event.target.checked });
                            plugins.reload();
                          })
                        }
                      />
                      Enabled
                    </label>
                  </li>
                ))}
              </ul>
            )
          }
        </Loaded>
      </section>
      <section className="card">
        <h2>Skills</h2>
        <Loaded resource={catalog}>
          {(data) =>
            data.skills.length === 0 ? (
              <p className="hint">No skills.</p>
            ) : (
              <ul className="rows">
                {data.skills.map((skill) => (
                  <li key={skill.name}>
                    <span className="rows__main">
                      {skill.name}
                      <small>{skill.description}</small>
                    </span>
                    {!skill.enabled && <span className="badge">off</span>}
                  </li>
                ))}
              </ul>
            )
          }
        </Loaded>
      </section>
      <section className="card">
        <h2>MCP servers</h2>
        <Loaded resource={catalog}>
          {(data) =>
            data.mcpServers.length === 0 ? (
              <p className="hint">No MCP servers are configured.</p>
            ) : (
              <ul className="rows">
                {data.mcpServers.map((server) => (
                  <li key={server.name}>
                    <span className="rows__main">{server.name}</span>
                    {server.status && <span className="badge">{server.status}</span>}
                  </li>
                ))}
              </ul>
            )
          }
        </Loaded>
      </section>
    </Page>
  );
}
