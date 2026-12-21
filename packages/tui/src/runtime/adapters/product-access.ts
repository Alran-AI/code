import { isLegacyManagedAlranProvider, type RateLimitMode } from "@alran/config";
import {
  isValidCompactionTriggerSetting,
  resolveCompactionTokenBudget,
} from "@alran/context-manager";
import {
  normalizeTuiPermissionMode,
  type TuiPermissionMode,
} from "../../application/permission-mode.js";
import type {
  TuiAccountStatus,
  TuiAccountStatusOptions,
  TuiActiveRunSnapshot,
  TuiCompactionResult,
  TuiContextSnapshotResponse,
  TuiInstructionSource,
  TuiMcpServer,
  TuiProjectMcpPreview,
  TuiModel,
  TuiModelSelection,
  TuiRuntimeDiagnostics,
  TuiSessionUsage,
  TuiSessionUsageSummary,
  TuiSkillList,
} from "../port.js";
import type { TuiRuntimeAccessContext } from "./access-context.js";
import type {
  AlranCreateProviderInput,
  AlranCodexOAuthStartResult,
  AlranCodexOAuthLoginOptions,
  AlranCodexOAuthStatus,
  AlranAlranModelSource,
  AlranProviderTemplate,
  AlranProviderTestResult,
  AlranRuntimeProviderView,
  AlranSaveProviderCandidateInput,
  AlranSaveProviderCandidateResult,
  AlranUpdateProviderInput,
} from "../../provider/contract.js";
import {
  normalizeAccountStatus,
  normalizeRuntimeDiagnostics,
} from "./normalizers.js";
import { projectTuiContextSnapshot } from "../projections/context-snapshot.js";

export class TuiProductAccess {
  constructor(
    private readonly context: TuiRuntimeAccessContext,
    private readonly defaultAgentName: string,
    private readonly workspaceDir?: string,
    private readonly options?: {
      /**
       * Reads the user `contextManagement.compactionTriggerAt` like the
       * Runtime's compactor does; undefined means the built-in trigger only.
       */
      readonly readCompactionTriggerAt?: () => number | undefined;
    },
  ) {}

  async getAccountStatus(
    sessionId?: string,
    options?: TuiAccountStatusOptions,
  ): Promise<TuiAccountStatus> {
    return normalizeAccountStatus(
      await this.context.service("runtime.account").getAccountStatus({
        ...(sessionId ? { sessionId } : {}),
        ...(options?.model
          ? { model: `${options.model.providerId}/${options.model.modelId}` }
          : {}),
      }),
    );
  }

  async getRuntimeDiagnostics(): Promise<TuiRuntimeDiagnostics> {
    return normalizeRuntimeDiagnostics(
      await this.context.service("runtime.diagnostics").getRuntimeDiagnostics(),
    );
  }

  getInstructionSources(
    workspaceDir: string,
  ): Promise<readonly TuiInstructionSource[]> {
    return this.context
      .service("runtime.instructions")
      .getInstructionSources({ workspaceDir });
  }

  async getPermissionMode(): Promise<TuiPermissionMode | undefined> {
    return normalizeTuiPermissionMode(
      await this.context.service("config.permission.read").getPermissionMode(),
    );
  }

  async setPermissionMode(mode: TuiPermissionMode): Promise<TuiPermissionMode> {
    return (
      normalizeTuiPermissionMode(
        await this.context
          .service("config.permission.write")
          .setPermissionMode({ mode }),
      ) ?? mode
    );
  }

  /** Undefined when this Runtime cannot read the switch. */
  async getPromptSuggestionEnabled(): Promise<boolean | undefined> {
    return this.context.service('config.prompt-suggestion.read').getPromptSuggestionEnabled();
  }

  /** Undefined when this Runtime cannot persist the switch. */
  async setPromptSuggestionEnabled(enabled: boolean): Promise<boolean | undefined> {
    return this.context
      .service('config.prompt-suggestion.write')
      .setPromptSuggestionEnabled(enabled);
  }

  /** Undefined when this Runtime cannot read the switch. */
  async getPtcEnabled(): Promise<boolean | undefined> {
    return this.context.service('config.ptc.read').getPtcEnabled();
  }

  /** Undefined when this Runtime cannot persist the switch. */
  async setPtcEnabled(enabled: boolean): Promise<boolean | undefined> {
    return this.context.service('config.ptc.write').setPtcEnabled(enabled);
  }

  /** Undefined when this Runtime cannot read the rate-limit behavior. */
  async getRateLimitMode(): Promise<string | undefined> {
    return this.context.service('config.rate-limit.read').getRateLimitMode();
  }

  /** Undefined when this Runtime cannot persist the rate-limit behavior. */
  async setRateLimitMode(mode: string, retryIntervalMs?: number): Promise<string | undefined> {
    // The CLI/TUI boundary only carries strings; the mode and interval are validated by the config writer.
    return this.context.service('config.rate-limit.write').setRateLimitMode(
      mode as RateLimitMode,
      retryIntervalMs,
    );
  }

  async listModels(sessionId?: string): Promise<TuiModel[]> {
    const service = this.context.service("model.list");
    const request = { ...(sessionId ? { sessionId } : {}) };
    return (await service.listModels(request)).map(projectTuiModelCatalogEntry);
  }

  async selectModel(
    model: TuiModelSelection,
    sessionId?: string,
  ): Promise<boolean> {
    const service = this.context.service("model.select");
    const request = modelRequest(model);
    if (!sessionId) return service.selectModel(request);

    const savedAsDefault = await service.selectModel(request);
    if (!savedAsDefault) return false;
    return this.selectSessionModel(model, sessionId);
  }

  setModelFavorite(
    model: TuiModelSelection,
    favorite: boolean,
  ): Promise<boolean> {
    return this.context.service("model.favorite").setModelFavorite({
      providerId: model.providerId,
      modelId: model.modelId,
      favorite,
    });
  }

  selectSessionModel(
    model: TuiModelSelection,
    sessionId: string,
  ): Promise<boolean> {
    return this.context.service("model.select").selectModel({
      ...modelRequest(model),
      sessionId,
    });
  }

  async listUserModelProviders(): Promise<readonly AlranRuntimeProviderView[]> {
    const providers = (await this.context
      .service("provider.list")
      .listUserModelProviders()) as unknown as readonly AlranRuntimeProviderView[];
    return providers.filter(
      (provider) =>
        !isLegacyManagedAlranProvider(provider.providerId, provider.baseUrl),
    );
  }

  async listProviderPresets(): Promise<readonly AlranProviderTemplate[]> {
    return (await this.context
      .service("provider.presets")
      .listProviderPresets()) as readonly AlranProviderTemplate[];
  }

  async getCodexOAuthStatus(): Promise<AlranCodexOAuthStatus> {
    return (await this.context
      .service("provider.codex-oauth.status")
      .getCodexOAuthStatus()) as AlranCodexOAuthStatus;
  }

  async startCodexOAuthLogin(
    options?: AlranCodexOAuthLoginOptions,
  ): Promise<AlranCodexOAuthStartResult> {
    return (await this.context
      .service("provider.codex-oauth.start")
      .startCodexOAuthLogin(options)) as AlranCodexOAuthStartResult;
  }

  async cancelCodexOAuthLogin(loginId: string): Promise<AlranCodexOAuthStatus> {
    return (await this.context
      .service("provider.codex-oauth.cancel")
      .cancelCodexOAuthLogin(loginId)) as AlranCodexOAuthStatus;
  }

  async getAlranApiKeyStatus(): Promise<{
    readonly hasApiKey: boolean;
    readonly maskedApiKey?: string;
    readonly cachedStatus?: AlranProviderTestResult["status"];
  }> {
    return (await this.context
      .service("provider.alran.status")
      .getAlranApiKeyStatus()) as {
      hasApiKey: boolean;
      maskedApiKey?: string;
      cachedStatus?: AlranProviderTestResult["status"];
    };
  }

  getAlranModelSource(): Promise<AlranAlranModelSource> {
    return this.context
      .service("provider.alran.source")
      .getAlranModelSource();
  }

  setAlranModelSource(
    source: AlranAlranModelSource,
  ): Promise<AlranAlranModelSource> {
    return this.context
      .service("provider.alran.source")
      .setAlranModelSource({ source });
  }

  async upsertAlranApiKey(input: {
    readonly apiKey: string;
    readonly saveAndUse?: boolean;
  }): Promise<void> {
    await this.context
      .service("provider.alran.upsert")
      .upsertAlranApiKey(input);
  }

  async createUserModelProvider(
    input: AlranCreateProviderInput,
  ): Promise<void> {
    await this.context.service("provider.create").createUserModelProvider({
      ...input,
      models: [...input.models],
    });
  }

  discoverUserModelsCandidate(
    input: import("../../provider/contract.js").AlranDiscoverProviderModelsInput,
  ) {
    return this.context
      .service("provider.discover")
      .discoverUserModelsCandidate(input);
  }

  async saveUserModelProviderCandidate({
    modelId,
    saveAndUse,
    skipConnectionTest,
    ...candidate
  }: AlranSaveProviderCandidateInput): Promise<AlranSaveProviderCandidateResult> {
    return (await this.context
      .service("provider.save-candidate")
      .saveUserModelProviderCandidate({
        candidate: {
          ...candidate,
          ...(candidate.models
            ? { models: candidate.models.map((model) => ({ ...model })) }
            : {}),
        },
        modelId,
        ...(skipConnectionTest !== undefined ? { skipConnectionTest } : {}),
        ...(saveAndUse !== undefined ? { saveAndUse } : {}),
      })) as AlranSaveProviderCandidateResult;
  }

  async updateUserModelProvider(
    input: AlranUpdateProviderInput,
  ): Promise<void> {
    await this.context.service("provider.update").updateUserModelProvider({
      ...input,
      ...(input.models ? { models: [...input.models] } : {}),
    });
  }

  async deleteUserModelProvider(providerId: string): Promise<void> {
    await this.context
      .service("provider.delete")
      .deleteUserModelProvider({ providerId });
  }

  async testUserModelProvider(
    providerId: string,
  ): Promise<AlranProviderTestResult> {
    return (await this.context
      .service("provider.test")
      .testUserModelProvider({ providerId })) as AlranProviderTestResult;
  }

  async testUserModel(
    providerId: string,
    modelId: string,
  ): Promise<AlranProviderTestResult> {
    return (await this.context
      .service("provider.test-model")
      .testUserModel({ providerId, modelId })) as AlranProviderTestResult;
  }

  async getSessionUsage(sessionId: string): Promise<TuiSessionUsage> {
    const response = await this.context
      .service("session.usage")
      .getSessionUsage({ id: sessionId });
    return {
      summary: response.summary,
      rows: response.rows,
    } as TuiSessionUsage;
  }

  async getSessionUsageSummary(
    sessionId: string,
  ): Promise<TuiSessionUsageSummary> {
    return (await this.context
      .service("session.usage-summary")
      .getSessionUsageSummary({ id: sessionId })) as TuiSessionUsageSummary;
  }

  async requestCompaction(
    sessionId: string,
    agentName = this.defaultAgentName,
    customInstructions?: string,
  ): Promise<TuiCompactionResult> {
    const response = await this.context
      .service("session.compaction")
      .requestCompaction({
        name: agentName,
        id: sessionId,
        reason: "ui_request",
        ...(customInstructions ? { customInstructions } : {}),
      });
    return {
      ...response,
      ...(response.tokensBefore !== undefined
        ? { tokensBefore: Number(response.tokensBefore) }
        : {}),
      ...(response.tokensAfter !== undefined
        ? { tokensAfter: Number(response.tokensAfter) }
        : {}),
    };
  }

  async getContextSnapshot(
    sessionId: string,
  ): Promise<TuiContextSnapshotResponse> {
    const service = this.context.service("session.context-snapshot");
    const [sessionResponse, messagesResponse, models] = await Promise.all([
      service.getSession({ id: sessionId }),
      service.getMessages({ id: sessionId, limit: 80 }),
      service.listModels({ sessionId }) as Promise<readonly TuiModel[]>,
    ]);
    const session = sessionResponse.session;
    if (!session)
      throw new Error(`Runtime did not return Session ${sessionId}.`);
    const selected = models.find((model) => model.selected === true);
    const model =
      selected &&
      (selected.providerId !== session.model?.providerId ||
        selected.modelId !== session.model?.modelId)
        ? selected
        : (session.model ?? selected);
    const snapshot = projectTuiContextSnapshot({
      messages: messagesResponse.messages ?? [],
      active: session.status?.statusType === 1,
      model,
    });
    const triggerAtTokens = resolveTuiCompactionTriggerAtTokens(
      snapshot.model?.contextWindow,
      // The trigger formula takes the model's configured output budget. The
      // Session model view omits it, so read it from the selected catalog row —
      // the same row the Runtime resolves the request's output limit from.
      selected?.maxOutputTokens,
      this.options?.readCompactionTriggerAt?.(),
    );
    if (triggerAtTokens === undefined) return snapshot;
    return {
      ...snapshot,
      compaction: {
        ...(snapshot.compaction ?? { state: "never" }),
        triggerAtTokens,
      },
    };
  }

  async getActiveRun(sessionId: string): Promise<TuiActiveRunSnapshot> {
    const service = this.context.service("session.active-run");
    const sessionResponse = await service.getSession({ id: sessionId });
    const session = sessionResponse.session;
    if (!session)
      throw new Error(`Runtime did not return Session ${sessionId}.`);
    const started = session.status?.statusType === 1;
    const [activeTurn, permissions, questionnaire] = started
      ? await Promise.all([
          service.getActiveTurn(sessionId),
          service.listPendingPermissions({}),
          service.getPendingQuestionnaire({
            name: session.agentName ?? this.defaultAgentName,
            sessionId,
          }),
        ])
      : [undefined, { requests: [] }, {}];
    const decisionBlocked =
      started &&
      (questionnaire.request !== undefined ||
        (permissions.requests ?? []).some(
          (request) => request.sessionId === sessionId,
        ));
    const turnId = activeTurn?.turnId;
    const steerable =
      started &&
      !decisionBlocked &&
      activeTurn?.busyReason === "turn" &&
      activeTurn.locallyOwned;
    return {
      schemaVersion: 1,
      sessionId,
      state: started
        ? decisionBlocked
          ? "decision-blocked"
          : "running"
        : session.status?.statusType === 2 || session.status?.statusType === 3
          ? "terminal"
          : "idle",
      ...(turnId ? { turnId } : {}),
      actions: { steer: steerable },
      ...(started && activeTurn?.ownedByOtherRuntime ? { runningElsewhere: true as const } : {}),
    };
  }

  async listSkills(
    agentName = this.defaultAgentName,
    keyword?: string,
    workspaceDir = this.workspaceDir,
  ): Promise<TuiSkillList> {
    const service = this.context.service("skill.list");
    const result = await service.listRuntimeSkills({
      agentName,
      ...(workspaceDir ? { workspaceDir } : {}),
      includePluginSkills: true,
    });
    const normalizedKeyword = keyword?.trim().toLocaleLowerCase();
    const skills = normalizedKeyword
      ? (result.skills ?? []).filter((skill) =>
          `${skill.name} ${skill.displayName ?? ""} ${skill.description ?? ""}`
            .toLocaleLowerCase()
            .includes(normalizedKeyword),
        )
      : (result.skills ?? []);
    return { skills, hasMore: false };
  }

  inspectProjectMcp(
    sessionId: string,
  ): Promise<TuiProjectMcpPreview | undefined> {
    return this.context
      .service("mcp.project.inspect")
      .inspectProjectMcp(sessionId);
  }
  async listMcpServers(
    keyword?: string,
    sessionId?: string,
  ): Promise<TuiMcpServer[]> {
    const request = {
      ...(keyword ? { keyword } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    const result = await this.context
      .service("mcp.list")
      .listMcpServers(request);
    return result.servers as TuiMcpServer[];
  }
}

function modelRequest(model: TuiModelSelection): {
  providerId: string;
  modelId: string;
  variant?: string;
  contextLimit?: number;
  thinking?: TuiModelSelection["thinking"];
} {
  const effort = model.thinking?.effort?.trim();
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    ...(model.variant !== undefined ? { variant: model.variant } : {}),
    ...(model.contextLimit !== undefined
      ? { contextLimit: model.contextLimit }
      : {}),
    ...(effort ? { thinking: { effort } } : {}),
  };
}

function projectTuiModelCatalogEntry(input: unknown): TuiModel {
  const model = input as TuiModel & {
    readonly thinkingConfig?: TuiModel["thinkingConfig"] & {
      readonly default_value?: string;
    };
  };
  const thinkingConfig = model.thinkingConfig;
  if (!thinkingConfig) return model;
  const { default_value: defaultValueSnakeCase, ...fields } = thinkingConfig;
  return {
    ...model,
    thinkingConfig: {
      ...fields,
      ...(fields.defaultValue !== undefined
        ? { defaultValue: fields.defaultValue }
        : defaultValueSnakeCase !== undefined
          ? { defaultValue: defaultValueSnakeCase }
          : {}),
    },
  };
}

/**
 * Resolves where automatic compaction starts for the current model, using the
 * Runtime's own trigger formula (`resolveCompactionTokenBudget`), so the status
 * line counts down to the same point the compactor fires at rather than to the
 * full window. Returns undefined when the window is unknown — the gauge then
 * has no trigger to count down to and stays silent.
 */
export function resolveTuiCompactionTriggerAtTokens(
  contextWindow: number | undefined,
  configuredMaxOutputTokens: number | undefined,
  configuredTriggerAt: number | undefined,
): number | undefined {
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  // The runtime warns once and ignores an invalid setting; match that here.
  const triggerAt =
    configuredTriggerAt !== undefined && isValidCompactionTriggerSetting(configuredTriggerAt)
      ? configuredTriggerAt
      : undefined;
  const { automaticTriggerAt } = resolveCompactionTokenBudget({
    contextWindow,
    configuredMaxOutputTokens: configuredMaxOutputTokens ?? 0,
    compactionTriggerAt: triggerAt,
  });
  return automaticTriggerAt;
}
