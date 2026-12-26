/**
 * React hooks over the WebTransport. Features use these instead of calling
 * the transport directly, keeping data-fetching logic in one place.
 */
import { useCallback, useEffect, useState } from 'react';
import { getTransport, type WebSession, type Message, type Result } from '../transport';
import type { RunRecord, RunView, RunLimits, EngineEvent, Board, StartRunInput, RunMessage, Verified } from '../transport';
import type { AgentProcess } from '@alran/web/server';

export function useSessions({ archived = false, search }: { archived?: boolean; search?: string }) {
  const [data, setData] = useState<WebSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const transport = getTransport();
    const res = await transport.listSessions({ archived, search });
    if (res.ok) setData(res.data);
    else setError(res.error);
    setLoading(false);
  }, [archived, search]);

  // Fetch on mount / param change. Calling load() during the render body
  // updates state while React is rendering, which breaks the Rules of Hooks.
  useEffect(() => { load(); }, [load]);

  return { sessions: data, loading, error, reload: load };
}

export function useSession(sessionId: string | null) {
  const [data, setData] = useState<WebSession | null>(null);
  const [loading, setLoading] = useState(!!sessionId);
  const [error, setError] = useState<Error | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [msgLoading, setMsgLoading] = useState(!!sessionId);
  const [msgError, setMsgError] = useState<Error | null>(null);

  const load = useCallback(async () => {
    if (!sessionId) return;
    setLoading(true);
    setError(null);
    setMsgLoading(true);
    setMsgError(null);

    const transport = getTransport();
    const [sRes, mRes] = await Promise.all([
      transport.getSession(sessionId),
      transport.getMessages(sessionId),
    ]);

    if (sRes.ok) setData(sRes.data);
    else setError(sRes.error);

    if (mRes.ok) setMessages(mRes.data);
    else setMsgError(mRes.error);

    setLoading(false);
    setMsgLoading(false);
  }, [sessionId]);

  useEffect(() => { load(); }, [load]);

  return { session: data, messages, loading, msgLoading, error, msgError, reload: load };
}

export function useRenameSession() {
  const [busy, setBusy] = useState(false);
  const rename = useCallback(async (sessionId: string, title: string) => {
    setBusy(true);
    const transport = getTransport();
    const res = await transport.renameSession(sessionId, title);
    setBusy(false);
    return res;
  }, []);
  return { rename, busy };
}

export function useArchiveSession() {
  const [busy, setBusy] = useState(false);
  const archive = useCallback(async (sessionId: string) => {
    setBusy(true);
    const transport = getTransport();
    const res = await transport.archiveSession(sessionId);
    setBusy(false);
    return res;
  }, []);
  return { archive, busy };
}

export function useDeleteSession() {
  const [busy, setBusy] = useState(false);
  const del = useCallback(async (sessionId: string) => {
    setBusy(true);
    const transport = getTransport();
    const res = await transport.deleteSession(sessionId);
    setBusy(false);
    return res;
  }, []);
  return { del, busy };
}

export function useStreamMessage() {
  const [busy, setBusy] = useState(false);
  const stream = useCallback(
    async (
      sessionId: string,
      message: string,
      onEvent: (event: { type: string; data: unknown }) => void,
    ) => {
      setBusy(true);
      const transport = getTransport();
      const res = await transport.streamMessage(sessionId, message, onEvent);
      setBusy(false);
      return res;
    },
    [],
  );
  return { stream, busy };
}

export type { WebSession, Message };
export { getTransport };

/* --------------------------------------------------------------- run hooks */

export function useRuns() {
  const [data, setData] = useState<RunRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const transport = getTransport();
    const res = await transport.listRuns();
    if (res.ok) setData(res.data);
    else setError(res.error);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  return { runs: data, loading, error, reload: load };
}

export function useRun(runId: string | null) {
  const [data, setData] = useState<RunView | null>(null);
  const [loading, setLoading] = useState(!!runId);
  const [error, setError] = useState<Error | null>(null);

  const load = useCallback(async () => {
    if (!runId) return;
    setLoading(true);
    setError(null);
    const transport = getTransport();
    const res = await transport.getRun(runId);
    if (res.ok) setData(res.data);
    else setError(res.error);
    setLoading(false);
  }, [runId]);

  useEffect(() => { load(); }, [load]);

  return { run: data, loading, error, reload: load };
}

export function useStartRun() {
  const [busy, setBusy] = useState(false);
  const start = useCallback(async (input: StartRunInput) => {
    setBusy(true);
    const transport = getTransport();
    const res = await transport.startRun(input);
    setBusy(false);
    return res;
  }, []);
  return { start, busy };
}

export function useRunMessage(runId: string) {
  const [busy, setBusy] = useState(false);
  const send = useCallback(async (message: RunMessage) => {
    setBusy(true);
    const transport = getTransport();
    const res = await transport.runMessage(runId, message);
    setBusy(false);
    return res;
  }, [runId]);
  return { send, busy };
}

export function useRunControl(runId: string) {
  const [busy, setBusy] = useState(false);
  const control = useCallback(async (kind: 'pause' | 'resume' | 'stop') => {
    setBusy(true);
    const transport = getTransport();
    let res: Result<void>;
    if (kind === 'pause') res = await transport.runPause(runId);
    else if (kind === 'resume') res = await transport.runResume(runId);
    else res = await transport.runStop(runId);
    setBusy(false);
    return res;
  }, [runId]);
  return { control, busy };
}

export function useRunReport(runId: string | null) {
  const [data, setData] = useState<string | null>(null);
  const [loading, setLoading] = useState(!!runId);
  const [error, setError] = useState<Error | null>(null);

  const load = useCallback(async () => {
    if (!runId) return;
    setLoading(true);
    setError(null);
    const transport = getTransport();
    const res = await transport.runReport(runId);
    if (res.ok) setData(res.data);
    else setError(res.error);
    setLoading(false);
  }, [runId]);

  useEffect(() => { load(); }, [load]);

  return { report: data, loading, error, reload: load };
}

export function useRunVerify(runId: string | null) {
  const [data, setData] = useState<Verified | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const verify = useCallback(async () => {
    if (!runId) return;
    setLoading(true);
    setError(null);
    const transport = getTransport();
    const res = await transport.runVerify(runId);
    if (res.ok) setData(res.data);
    else setError(res.error);
    setLoading(false);
    return res;
  }, [runId]);

  return { verify: data, loading, error, runVerify: verify };
}

export function useRunDiff(runId: string | null) {
  const [data, setData] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const load = useCallback(async () => {
    if (!runId) return;
    setLoading(true);
    setError(null);
    const transport = getTransport();
    const res = await transport.runDiff(runId);
    if (res.ok) setData(res.data);
    else setError(res.error);
    setLoading(false);
  }, [runId]);

  useEffect(() => { load(); }, [load]);

  return { diff: data, loading, error, reload: load };
}

export function useAgents() {
  const [data, setData] = useState<AgentProcess[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const transport = getTransport();
    const res = await transport.listAgents();
    if (res.ok) setData(res.data);
    else setError(res.error);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  return { agents: data, loading, error, reload: load };
}

export function useStopAgent() {
  const [busy, setBusy] = useState(false);
  const stop = useCallback(async (pid: number) => {
    setBusy(true);
    const transport = getTransport();
    const res = await transport.stopAgent(pid);
    setBusy(false);
    return res;
  }, []);
  return { stop, busy };
}

export type {
  RunRecord,
  RunView,
  RunLimits,
  EngineEvent,
  Board,
  StartRunInput,
  RunMessage,
  Verified,
  AgentProcess,
};
