import type { Health as HealthData } from '../../../src/shared/protocol.ts';
import { useResource } from '../lib/api.ts';
import { bytes } from '../lib/format.ts';
import { Loaded, Page } from '../ui/components.tsx';

function Meter({ label, used, total, detail }: { label: string; used: number; total: number; detail: string }) {
  const share = total ? used / total : 0;
  return (
    <section className="card">
      <h2>{label}</h2>
      <span className={share > 0.9 ? 'meter meter--full' : 'meter'}>
        <span className="meter__bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
          <span style={{ width: `${Math.min(100, share * 100)}%` }} />
        </span>
        {Math.round(share * 100)}%
      </span>
      <p className="hint">{detail}</p>
    </section>
  );
}

export function Health() {
  const health = useResource<HealthData>('/api/health', 5000);
  return (
    <Page title="Health">
      <Loaded resource={health}>
        {(data) => (
          <>
            {data.warnings.length === 0 ? (
              <p className="banner banner--ok">Nothing is about to run full.</p>
            ) : (
              data.warnings.map((warning) => (
                <p key={warning} className="banner banner--error" role="alert">
                  {warning}
                </p>
              ))
            )}
            <div className="board">
              {data.disks.map((disk) => (
                <Meter key={disk.label} label={disk.label} used={disk.totalBytes - disk.freeBytes} total={disk.totalBytes} detail={`${bytes(disk.freeBytes)} free of ${bytes(disk.totalBytes)} · ${disk.path}`} />
              ))}
              <Meter label="Memory" used={data.memory.totalBytes - data.memory.availableBytes} total={data.memory.totalBytes} detail={`${bytes(data.memory.availableBytes)} available of ${bytes(data.memory.totalBytes)}`} />
              <Meter label="Load" used={Math.min(data.load[0], data.cpus)} total={data.cpus} detail={`${data.load.map((value) => value.toFixed(2)).join('  ')} on ${data.cpus} processors`} />
            </div>
          </>
        )}
      </Loaded>
    </Page>
  );
}
