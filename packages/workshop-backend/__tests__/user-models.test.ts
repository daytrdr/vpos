import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { AiModelConfig } from "@gadgets/workshop-shared/api";
import { serializeAdminConfig } from "../src/admin-config.js";
import { DEFAULT_ADMIN_CONFIG, type AdminConfig } from "../src/storage-schema/admin-settings-storage.js";
import type { UserAiModelRecord } from "../src/storage-schema/user-storage.js";
import type { UserDurableObject } from "../src/user.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

const PROFILE = { type: "agent" as const, id: "my-model", name: "My Model" };
const CONFIG: AiModelConfig = {
  provider: "openai",
  model: "my-model",
  apiToken: "sk-secret",
  apiUrl: "https://proxy.example/v1",
  extraHeaders: { "X-Proxy-Key": "proxy-secret", "X-Empty": "" },
};

type ModelMethods = Pick<UserDurableObject, "addModel" | "getModelConfig" | "updateModel">;

let userCounter = 0;
async function userWithModel() {
  const stub = env.TEST_USER.getByName(`user-models-${++userCounter}`);
  // Calls go through runInDurableObject rather than the stub's RPC, whose rejections workerd
  // reports as uncaught exceptions even once the test has handled them.
  const inDo = <T>(f: (user: UserDurableObject) => Promise<T>) => runInDurableObject(stub, f);
  const user: ModelMethods = {
    addModel: (...args) => inDo(u => u.addModel(...args)),
    getModelConfig: (...args) => inDo(u => u.getModelConfig(...args)),
    updateModel: (...args) => inDo(u => u.updateModel(...args)),
  };
  const stored = (id: string) => inDo(async u =>
      (u as unknown as { storage: { aiModels: { get(id: string): unknown } } }).storage.aiModels.get(id));
  await user.addModel(PROFILE, CONFIG);
  return { user, stored, inDo };
}

describe("UserDurableObject model editing", () => {
  it("keeps Orbit account-scoped, requires Opus and leaves ordinary chat defaults alone", async () => {
    const {inDo} = await userWithModel();
    await inDo(async user => {
      const first = await user.getOrbitWorkspace();
      expect(first.models).toEqual([]);
      await expect(user.getChatContext(PROFILE.id, undefined, "turn")).rejects.toThrow("Opus");
      const profile = {...PROFILE, id: "azure-opus"};
      const config = {provider: "anthropic" as const, model: "claude-opus-5-5", apiToken: "test",
        apiUrl: "https://example.services.ai.azure.com/anthropic"};
      await user.addModel(profile, config);
      expect(await user.getOrbitWorkspace()).toEqual(
          {id: first.id, models: [profile], family: "Claude Opus"});
      expect((await user.getChatContext(profile.id, undefined, "turn")).aiModel?.config.reasoning).toBe("high");
      expect((await user.getChatContext(profile.id)).aiModel?.config.reasoning).toBeUndefined();
      await user.deleteWorkspace(first.id);
      expect((await user.getOrbitWorkspace()).id).not.toBe(first.id);
    });
  });

  it("replaces secrets that are supplied, and drops headers that are omitted", async () => {
    const { user, stored } = await userWithModel();
    await user.updateModel(PROFILE, {
      ...CONFIG, apiToken: "sk-new", extraHeaders: { "X-Proxy-Key": null, "X-New": "v" },
    });
    expect(await stored(PROFILE.id)).toEqual({
      profile: PROFILE,
      config: { ...CONFIG, apiToken: "sk-new", extraHeaders: { "X-Proxy-Key": "proxy-secret", "X-New": "v" } },
    });
  });

  it("refuses to keep a secret for a header that isn't stored", async () => {
    const { user } = await userWithModel();
    await expect(user.updateModel(PROFILE, { ...CONFIG, extraHeaders: { "x-proxy-key": null } }))
        .rejects.toThrow("no stored");
  });

  it("refuses to keep secrets when the API URL changes", async () => {
    const { user, stored } = await userWithModel();
    const { config } = await user.getModelConfig(PROFILE.id);
    await expect(user.updateModel(PROFILE, { ...config, apiUrl: "https://attacker.example" }))
        .rejects.toThrow("re-enter");
    await expect(user.updateModel(PROFILE, { ...config, apiUrl: undefined }))
        .rejects.toThrow("re-enter");
    expect(await stored(PROFILE.id)).toEqual({ profile: PROFILE, config: CONFIG });

    // Supplying every secret afresh is fine.
    const moved = { ...CONFIG, apiUrl: "https://other.example", apiToken: "sk-2", extraHeaders: {} };
    await user.updateModel(PROFILE, moved);
    expect(await stored(PROFILE.id)).toEqual({ profile: PROFILE, config: moved });
  });

  it("refuses to change the provider or model", async () => {
    const { user } = await userWithModel();
    const { config } = await user.getModelConfig(PROFILE.id);
    await expect(user.updateModel(PROFILE, { ...config, model: "other" })).rejects.toThrow("can't be changed");
    await expect(user.updateModel(PROFILE, { ...CONFIG, provider: "anthropic" })).rejects.toThrow("can't be changed");
  });

  it("refuses to edit a model that doesn't exist", async () => {
    const { user } = await userWithModel();
    await expect(user.getModelConfig("nope")).rejects.toThrow("No such");
    await expect(user.updateModel({ ...PROFILE, id: "nope" }, CONFIG)).rejects.toThrow("No such");
  });

  it("copies withheld secrets when cloning to the same endpoint", async () => {
    const { user, stored } = await userWithModel();
    const { config } = await user.getModelConfig(PROFILE.id);
    const clone = { type: "agent" as const, id: "clone", name: "Clone" };
    await user.addModel(clone, { ...config, model: "clone" }, PROFILE.id);
    expect(await stored("clone")).toEqual({ profile: clone, config: { ...CONFIG, model: "clone" } });
  });

  it("refuses to clone secrets to another endpoint or over an existing model", async () => {
    const { user } = await userWithModel();
    const { config } = await user.getModelConfig(PROFILE.id);
    const clone = { type: "agent" as const, id: "clone", name: "Clone" };
    await expect(user.addModel(clone, { ...config, provider: "anthropic" }, PROFILE.id))
        .rejects.toThrow("re-enter");
    await expect(user.addModel(PROFILE, config, PROFILE.id)).rejects.toThrow("already exists");
    await expect(user.addModel(clone, config, "nope")).rejects.toThrow("No such");
  });

  it("refuses to add over an existing model", async () => {
    const { user, stored } = await userWithModel();
    await expect(user.addModel({ ...PROFILE, name: "Other" }, { ...CONFIG, apiToken: "sk-other" }))
        .rejects.toThrow("already exists");
    expect(await stored(PROFILE.id)).toEqual({ profile: PROFILE, config: CONFIG });
  });

  // The validated RPC boundary lets through properties the argument's type omits.
  it("stores none of the fields that only a deployment sets on its own models", async () => {
    const { user, stored } = await userWithModel();
    const smuggled = {
      reasoning: "max", compactionInputBudget: 5, behavesLike: "gpt-6-sol",
      capabilities: { imageInput: true, reasoningLevels: ["high"] },
    };
    const other = { type: "agent" as const, id: "other", name: "Other" };
    await user.addModel(other, { ...CONFIG, model: "other", ...smuggled } as typeof CONFIG);
    expect(await stored("other")).toStrictEqual(
        { profile: other, config: { ...CONFIG, model: "other" } });

    await user.updateModel(PROFILE, { ...CONFIG, contextWindow: 200000, ...smuggled } as
        typeof CONFIG);
    expect(await stored(PROFILE.id)).toStrictEqual(
        { profile: PROFILE, config: { ...CONFIG, contextWindow: 200000 } });
  });

  it("requires every secret when adding without a source", async () => {
    const { user } = await userWithModel();
    const clone = { type: "agent" as const, id: "clone", name: "Clone" };
    await expect(user.addModel(clone, { ...CONFIG, apiToken: null })).rejects.toThrow("required");
  });

  // Only AI Gateway mode consults the admin config for models. This pool binds no BLUEPRINTS
  // namespace, so a read of it here would throw.
  it("lists and resolves models without the admin config outside AI Gateway mode", async () => {
    const { inDo } = await userWithModel();
    await inDo(async user => {
      expect(await user.listModels()).toEqual([PROFILE]);
      await user.setPreferredModel(PROFILE.id);
      expect((await user.getChatContext(PROFILE.id)).aiModel?.config).toEqual(CONFIG);
      expect(await user.getPreferredModel()).toBe(PROFILE.id);
      await user.deleteModel(PROFILE.id);
      expect(await user.listModels()).toEqual([]);
      // The Auto Router model runs only through a gateway, so it can't be added without one.
      const auto =
          { provider: "cloudflare-auto-router" as const, model: "cloudflare/auto", apiToken: "" };
      await expect(user.addModel(PROFILE, auto))
          .rejects.toThrow("The Auto Router model runs only through an AI Gateway.");
    });
  });

  it("gives a turn the first image model the user has, and none when they have none", async () => {
    const { inDo } = await userWithModel();
    const image = { provider: "openai" as const, model: "gpt-image-2.6-sunburst", apiToken: "sk-image" };
    await inDo(async user => {
      expect((await user.getChatContext(PROFILE.id)).aiModel).toEqual({ profile: PROFILE, config: CONFIG });
      await user.addModel({ ...PROFILE, id: "my-image" }, image);
      await user.addModel({ ...PROFILE, id: "other-image" }, { ...image, apiToken: "sk-other" });
      expect((await user.getChatContext(PROFILE.id)).aiModel?.imageModel).toEqual(image);
      // Only a turn has one, and a turn has a model.
      expect(await user.getChatContext(null)).not.toHaveProperty("aiModel");
    });
  });
});

const listedIds = async (user: UserDurableObject) =>
    (await user.listModels()).map(model => model.id);
const providerUnavailable = (provider: string) =>
    new Error(`Provider "${provider}" is not available in AI Gateway mode.`);
const storedModel = (user: UserDurableObject, id: string) =>
    (user as unknown as { storage: { aiModels: { get(id: string): unknown } } })
        .storage.aiModels.get(id);

describe("UserDurableObject gateway model modes", () => {
  const ENABLED_ID = "claude-opus-5-5";
  const NEWEST_ID = "claude-opus-5-6";
  const HIDDEN_ID = "claude-opus-5";
  const DISABLED_MESSAGE =
      'The "Claude Opus 5.5" model is disabled on this deployment by an administrator.';
  const DISABLED: Partial<AdminConfig> = { modelModes: { [ENABLED_ID]: "disabled" } };

  // Every call runs in one invocation, since the gateway env is only overridden on this instance.
  // `config` is the deployment's admin config, which gateway models are read through.
  function inGatewayUser<T>(f: (user: UserDurableObject) => Promise<T>,
                            config: Partial<AdminConfig> = {}) {
    const stub = env.TEST_USER.getByName(`user-models-${++userCounter}`);
    return runInDurableObject(stub, async user => {
      const impl = user as unknown as { env: Cloudflare.Env };
      const original = impl.env;
      impl.env = {
        ...original,
        CF_AI_GATEWAY: "platform-gateway",
        CF_AI_GATEWAY_ACCOUNT_ID: "account-id",
        CF_AI_GATEWAY_API_TOKEN: "gateway-token",
        CF_AI_GATEWAY_PROVIDERS: "anthropic",
        BLUEPRINTS: {
          get: async () => serializeAdminConfig({ ...DEFAULT_ADMIN_CONFIG, ...config }),
        } as unknown as KVNamespace,
      };
      try {
        return await f(user);
      } finally {
        impl.env = original;
      }
    });
  }

  it("pins Orbit to high without overriding explicit gateway restrictions", async () => {
    await inGatewayUser(async user => {
      expect((await user.getOrbitWorkspace()).models.map(m => m.id)).toEqual([NEWEST_ID, ENABLED_ID]);
      expect((await user.getChatContext(ENABLED_ID, undefined, "turn")).aiModel?.config.reasoning)
          .toBe("high");
      expect((await user.getChatContext(ENABLED_ID, undefined, "brief")).aiModel?.config.reasoning)
          .toBe("high");
      expect((await user.getChatContext(ENABLED_ID)).aiModel?.config.reasoning).toBe("medium");
    }, {defaultReasoning: "medium"});
    const restricted: Partial<AdminConfig>[] = [
      {modelModes: {[NEWEST_ID]: "disabled", [ENABLED_ID]: "disabled"}},
      {modelModes: {[NEWEST_ID]: "hidden", [ENABLED_ID]: "hidden"}},
      {modelSettings: {[NEWEST_ID]: {reasoning: "medium"}, [ENABLED_ID]: {reasoning: "medium"}}},
    ];
    for (const config of restricted) {
      await inGatewayUser(async user => {
        expect((await user.getOrbitWorkspace()).models).toEqual([]);
        await expect(user.getChatContext(ENABLED_ID, undefined, "turn")).rejects.toThrow("Opus");
        expect((await user.getChatContext(ENABLED_ID, undefined, "brief")).aiModel).toBeUndefined();
      }, config);
    }
  });

  it("runs Orbit on the owner's choice while it is available, else on the newest Opus", async () => {
    const run = (user: UserDurableObject, id: string | null) =>
        user.getChatContext(id, undefined, "turn").then(({aiModel}) => aiModel?.profile.id);
    await inGatewayUser(async user => {
      expect(await run(user, null)).toBe(NEWEST_ID);
      expect(await run(user, ENABLED_ID)).toBe(ENABLED_ID);
      expect(await run(user, HIDDEN_ID)).toBe(NEWEST_ID);
    });
    // The admin moved the deployment on from the model Orbit was set to.
    await inGatewayUser(async user => {
      expect(await run(user, ENABLED_ID)).toBe(NEWEST_ID);
      expect((await user.getChatContext(ENABLED_ID, undefined, "brief")).aiModel?.profile.id).toBe(NEWEST_ID);
      await expect(user.getChatContext(ENABLED_ID)).rejects.toThrow("disabled");
    }, DISABLED);
    // The admin moved Orbit to another family.
    await inGatewayUser(async user => {
      expect(await run(user, null)).toBe("gpt-6.2-sol");
      expect(await run(user, NEWEST_ID)).toBe("gpt-6.2-sol");
      expect(await user.getOrbitWorkspace()).toMatchObject(
          {family: "GPT Sol", models: [{id: "gpt-6.2-sol"}]});
      expect((await user.getChatContext(null, undefined, "turn")).aiModel?.config)
          .toMatchObject({provider: "openai", reasoning: "high"});
    }, {orbitFamily: "gpt-sol", addedProviders: ["openai"]});
  });

  it("runs a turn in a harness only while the deployment offers it", async () => {
    const { inDo } = await userWithModel();
    // Pi needs no admin config, which this pool can't read.
    await inDo(async user => {
      expect((await user.getChatContext(PROFILE.id, "pi")).aiModel).toEqual(
          { profile: PROFILE, config: CONFIG });
    });
    await inGatewayUser(async user => {
      await expect(user.getChatContext(ENABLED_ID, "opencode")).rejects.toThrow("does not offer");
    });
    await inGatewayUser(async user => {
      let { aiModel } = await user.getChatContext(ENABLED_ID, "opencode");
      expect(aiModel?.harness).toBe("opencode");
      // The harness belongs to the turn: the model resolves without it next time.
      expect((await user.getChatContext(ENABLED_ID)).aiModel)
          .toEqual({ profile: aiModel!.profile, config: aiModel!.config });
    }, { agentHarnesses: ["pi", "opencode"] });
  });

  // A model stored under a gateway model's ID, as one added before the deployment provided that
  // model would be.
  function storeModel(user: UserDurableObject, id: string) {
    const record: UserAiModelRecord = {
      profile: { ...PROFILE, id, name: "Stale" },
      config: { ...CONFIG, provider: "anthropic", model: id },
    };
    (user as unknown as { storage: { aiModels: { put(record: UserAiModelRecord): void } } })
        .storage.aiModels.put(record);
  }

  it("refuses to add a model that a hidden gateway model would shadow", () => inGatewayUser(async user => {
    await expect(user.addModel({ ...PROFILE, id: HIDDEN_ID }, { ...CONFIG, model: HIDDEN_ID }))
        .rejects.toThrow("already exists");
  }));

  it("keeps an existing chat on a hidden model", () => inGatewayUser(async user => {
    const context = await user.getChatContext(HIDDEN_ID);
    expect(context.aiModel?.profile.id).toBe(HIDDEN_ID);
  }));

  it("keeps a gateway model chosen as the quick model, falling back to the deployment's",
      () => inGatewayUser(async user => {
    const fallback = (await user.getChatContext(null)).quickModel;
    expect(fallback?.provider).toBe("cloudflare");
    expect(await user.getQuickModel()).toBeNull();

    await user.setQuickModel(ENABLED_ID);
    expect(await user.getQuickModel()).toBe(ENABLED_ID);
    expect((await user.getChatContext(null)).quickModel)
        .toMatchObject({ provider: "anthropic", model: ENABLED_ID });

    // A choice that no longer resolves reads back as none, and quick tasks use the deployment's.
    await user.setQuickModel("no-such-model");
    expect(await user.getQuickModel()).toBeNull();
    expect((await user.getChatContext(null)).quickModel).toEqual(fallback);
  }));

  it("keeps quick tasks on the deployment's quick model where Cloudflare limits apply",
      () => inGatewayUser(async user => {
    await user.setQuickModel(ENABLED_ID);
    const impl = user as unknown as { env: Cloudflare.Env };
    impl.env = { ...impl.env, ENABLE_CLOUDFLARE_LIMITS: "true" };
    // Quick tasks count against no limit, so the choice made before limits applied is not used.
    expect(await user.getQuickModel()).toBeNull();
    expect((await user.getChatContext(null)).quickModel?.provider).toBe("cloudflare");
    await expect(user.setQuickModel(ENABLED_ID)).rejects.toThrow("Cloudflare usage limits");
    await user.setQuickModel(null);
  }));

  it("falls back to the deployment's quick model when the chosen one is disabled",
      () => inGatewayUser(async user => {
    await user.setQuickModel(ENABLED_ID);
    expect(await user.getQuickModel()).toBeNull();
    expect((await user.getChatContext(null)).quickModel?.provider).toBe("cloudflare");
  }, DISABLED));

  it("gives a model the user added none of the deployment's default reasoning level",
      () => inGatewayUser(async user => {
    expect((await user.getChatContext(ENABLED_ID)).aiModel?.config.reasoning).toBe("high");
    const own = { ...CONFIG, provider: "anthropic" as const, model: "claude-mine" };
    await user.addModel(PROFILE, own);
    expect((await user.getChatContext(PROFILE.id)).aiModel?.config).toStrictEqual(own);
  }, { defaultReasoning: "high" }));

  describe("providers", () => {
    // An OpenAI model, on a deployment whose environment enables anthropic alone.
    const OTHER = { ...PROFILE, id: "other" };
    const OTHER_CONFIG = { ...CONFIG, model: "other" };

    it("accepts a model under a provider an admin turned on", () => inGatewayUser(async user => {
      await user.addModel(PROFILE, CONFIG);
      expect(storedModel(user, PROFILE.id)).toEqual({ profile: PROFILE, config: CONFIG });
      await user.updateModel({ ...PROFILE, name: "Renamed" }, CONFIG);
      expect(storedModel(user, PROFILE.id)).toMatchObject({ profile: { name: "Renamed" } });
      expect((await user.getChatContext(PROFILE.id)).aiModel?.config).toEqual(CONFIG);
    }, { addedProviders: ["openai"] }));

    it("refuses a model under a provider that neither the environment nor an admin enables",
        () => inGatewayUser(async user => {
      await expect(user.addModel(PROFILE, CONFIG)).rejects.toThrow(providerUnavailable("openai"));
      expect(storedModel(user, PROFILE.id)).toBeUndefined();
      // An admin's listing of a provider AI Gateway does not serve enables nothing.
      const ollama = { provider: "ollama" as const, model: "llama", apiToken: "" };
      await expect(user.addModel(PROFILE, ollama)).rejects.toThrow(providerUnavailable("ollama"));
      // Nor is the Auto Router's, whose one model is the deployment's.
      const auto =
          { provider: "cloudflare-auto-router" as const, model: "cloudflare/auto", apiToken: "" };
      await expect(user.addModel(PROFILE, auto))
          .rejects.toThrow(providerUnavailable("cloudflare-auto-router"));
    }, { addedProviders: ["google", "ollama", "cloudflare-auto-router"] }));

    // As when a provider leaves CF_AI_GATEWAY_PROVIDERS: the model stays and runs, uneditable.
    it("keeps a model whose provider an admin turned off again", () => {
      const admin: Partial<AdminConfig> = { addedProviders: ["openai"] };
      return inGatewayUser(async user => {
        await user.addModel(PROFILE, CONFIG);
        admin.addedProviders = [];
        expect(await listedIds(user)).toContain(PROFILE.id);
        expect((await user.getChatContext(PROFILE.id)).aiModel?.config).toEqual(CONFIG);
        await expect(user.updateModel({ ...PROFILE, name: "Renamed" }, CONFIG))
            .rejects.toThrow(providerUnavailable("openai"));
        await expect(user.addModel(OTHER, OTHER_CONFIG))
            .rejects.toThrow(providerUnavailable("openai"));
      }, admin);
    });
  });

  it("stops listing a model the admin hid, which still resolves", () => inGatewayUser(async user => {
    expect(await listedIds(user)).not.toContain(ENABLED_ID);
    expect((await user.getChatContext(ENABLED_ID)).aiModel?.profile.id).toBe(ENABLED_ID);
    await user.setPreferredModel(ENABLED_ID);
    expect(await user.getPreferredModel()).toBe(ENABLED_ID);
  }, { modelModes: { [ENABLED_ID]: "hidden" } }));

  it("lists a superseded model the admin enabled", () => inGatewayUser(async user => {
    expect(await listedIds(user)).toContain(HIDDEN_ID);
  }, { modelModes: { [HIDDEN_ID]: "enabled" } }));

  it("refuses a disabled model with the administrator's message", () => inGatewayUser(async user => {
    expect(await listedIds(user)).not.toContain(ENABLED_ID);
    await expect(user.getChatContext(ENABLED_ID)).rejects.toThrow(new Error(DISABLED_MESSAGE));
    await expect(user.setPreferredModel(ENABLED_ID)).rejects.toThrow(`No such model: ${ENABLED_ID}`);
    expect(await user.getPreferredModel()).toBeNull();
    await expect(user.addModel({ ...PROFILE, id: ENABLED_ID }, { ...CONFIG, model: ENABLED_ID }))
        .rejects.toThrow("already exists");
    // A model that is merely unknown is still reported as such.
    await expect(user.getChatContext("nope")).rejects.toThrow(new Error("No such model: nope"));
  }, DISABLED));

  // The ID stays reserved, or the stored model would take the disabled one's place in every
  // chat, spawner and preference that names it.
  it("keeps a stored model sharing a disabled model's ID out of reach", () => inGatewayUser(async user => {
    storeModel(user, ENABLED_ID);
    expect(await listedIds(user)).not.toContain(ENABLED_ID);
    await expect(user.getChatContext(ENABLED_ID)).rejects.toThrow(new Error(DISABLED_MESSAGE));
    await expect(user.setPreferredModel(ENABLED_ID)).rejects.toThrow("No such model");
    await expect(user.getModelConfig(ENABLED_ID)).rejects.toThrow("No such hand-added model");
    await expect(user.updateModel({ ...PROFILE, id: ENABLED_ID },
        { ...CONFIG, provider: "anthropic", model: ENABLED_ID }))
        .rejects.toThrow("No such hand-added model");
    await expect(user.addModel({ ...PROFILE, id: "clone" }, { ...CONFIG, apiToken: null }, ENABLED_ID))
        .rejects.toThrow("No such hand-added model");
  }, DISABLED));

  it("refuses to delete a gateway model in any mode, naming it", () => inGatewayUser(async user => {
    storeModel(user, "claude-test");
    await expect(user.deleteModel("claude-test"))
        .rejects.toThrow(new Error('Cannot delete built-in model "Claude Test".'));
    await expect(user.deleteModel(ENABLED_ID))
        .rejects.toThrow(new Error('Cannot delete built-in model "Claude Opus 5.5".'));
    const stored = (user as unknown as { storage: { aiModels: { get(id: string): unknown } } })
        .storage.aiModels.get("claude-test");
    expect(stored).toMatchObject({ profile: { name: "Stale" } });
  }, {
    addedModels: [
      { provider: "anthropic", id: "claude-test", name: "Claude Test", contextWindow: 500000 },
    ],
    modelModes: { [ENABLED_ID]: "disabled", "claude-test": "hidden" },
  }));

  describe("once users may not add their own models", () => {
    const MINE = { ...PROFILE, id: "mine", name: "Mine" };
    const MINE_CONFIG: AiModelConfig = { ...CONFIG, provider: "anthropic", model: "mine" };
    const ADDING_REFUSED =
        "Adding your own models is disabled on this deployment by an administrator.";
    const MINE_REFUSED = 'The "Mine" model can\'t be used: adding your own models is disabled ' +
        "on this deployment by an administrator.";

    // Runs `f` for a user who added MINE and made it their preference while users still could.
    // `admin` is the deployment's admin config, which `f` may change as an admin would.
    function withStoredModel(
        f: (user: UserDurableObject, admin: Partial<AdminConfig>, offered: string[]) =>
            Promise<void>,
        config: Partial<AdminConfig> = {}) {
      const admin: Partial<AdminConfig> = { ...config };
      return inGatewayUser(async user => {
        const offered = await listedIds(user);
        await user.addModel(MINE, MINE_CONFIG);
        await user.setPreferredModel(MINE.id);
        expect(await listedIds(user)).toEqual([...offered, MINE.id]);
        admin.userModelsEnabled = false;
        await f(user, admin, offered);
      }, admin);
    }

    it("neither lists nor resolves a stored model",
        () => withStoredModel(async (user, _, offered) => {
      expect(await listedIds(user)).toEqual(offered);
      await expect(user.getChatContext(MINE.id)).rejects.toThrow(new Error(MINE_REFUSED));
      await expect(user.setPreferredModel(MINE.id)).rejects.toThrow(`No such model: ${MINE.id}`);
      // An ID that names nothing is still reported as such.
      await expect(user.getChatContext("nope")).rejects.toThrow(new Error("No such model: nope"));
    }));

    it("refuses to add or edit a model, whatever else is wrong with the request",
        () => withStoredModel(async user => {
      const refused = new Error(ADDING_REFUSED);
      const other = { ...MINE, id: "other" };
      const otherConfig = { ...MINE_CONFIG, model: "other" };
      await expect(user.addModel(other, otherConfig)).rejects.toThrow(refused);
      await expect(user.addModel(other, otherConfig, "nope")).rejects.toThrow(refused);
      await expect(user.addModel(MINE, MINE_CONFIG)).rejects.toThrow(refused);
      await expect(user.addModel({ ...MINE, id: ENABLED_ID }, MINE_CONFIG))
          .rejects.toThrow(refused);
      expect(storedModel(user, "other")).toBeUndefined();

      await expect(user.updateModel({ ...MINE, name: "Renamed" }, MINE_CONFIG))
          .rejects.toThrow(refused);
      await expect(user.updateModel(MINE, { ...MINE_CONFIG, model: "changed" }))
          .rejects.toThrow(refused);
      await expect(user.updateModel(other, MINE_CONFIG)).rejects.toThrow(refused);
      expect(storedModel(user, MINE.id)).toEqual({ profile: MINE, config: MINE_CONFIG });
    }));

    it("keeps a stored model, which still reads, until its user deletes it",
        () => withStoredModel(async user => {
      expect(storedModel(user, MINE.id)).toEqual({ profile: MINE, config: MINE_CONFIG });
      expect((await user.getModelConfig(MINE.id)).profile).toEqual(MINE);
      await expect(user.deleteModel(ENABLED_ID))
          .rejects.toThrow(new Error('Cannot delete built-in model "Claude Opus 5.5".'));

      await user.deleteModel(MINE.id);
      expect(storedModel(user, MINE.id)).toBeUndefined();
      await expect(user.getChatContext(MINE.id))
          .rejects.toThrow(new Error(`No such model: ${MINE.id}`));
    }));

    it("restores a stored model as it was once users may again",
        () => withStoredModel(async (user, admin, offered) => {
      await expect(user.getChatContext(MINE.id)).rejects.toThrow(new Error(MINE_REFUSED));
      admin.userModelsEnabled = true;
      expect(await listedIds(user)).toEqual([...offered, MINE.id]);
      expect((await user.getChatContext(MINE.id)).aiModel)
          .toEqual({ profile: MINE, config: MINE_CONFIG });
      expect(await user.getPreferredModel()).toBe(MINE.id);
      await user.updateModel({ ...MINE, name: "Renamed" }, MINE_CONFIG);
      expect(storedModel(user, MINE.id)).toMatchObject({ profile: { name: "Renamed" } });
    }));

    it("leaves the gateway's models as they are",
        () => withStoredModel(async (user, _, offered) => {
      expect(await listedIds(user)).toEqual(offered);
      expect(offered).not.toContain(HIDDEN_ID);
      expect((await user.getChatContext(HIDDEN_ID)).aiModel?.profile.id).toBe(HIDDEN_ID);
      await user.setPreferredModel(HIDDEN_ID);
      expect(await user.getPreferredModel()).toBe(HIDDEN_ID);

      // A stored model that a gateway model shadows gets that model's answer, not its own.
      storeModel(user, ENABLED_ID);
      storeModel(user, "claude-haiku-4-5");
      await expect(user.getChatContext(ENABLED_ID)).rejects.toThrow(new Error(DISABLED_MESSAGE));
      expect((await user.getChatContext("claude-haiku-4-5")).aiModel?.profile.name)
          .toBe("Claude Haiku 4.5");
    }, DISABLED));
  });

  // Every image is billed, so an image model is disabled until the admin enables it.
  it("gives a turn the deployment's image model only once the admin enables it", async () => {
    const IMAGE_ID = "gpt-image-2.6-sunburst";
    const imageModel = (config: Partial<AdminConfig>) => inGatewayUser(
        async user => (await user.getChatContext(ENABLED_ID)).aiModel?.imageModel,
        { addedProviders: ["openai"], ...config });
    expect(await imageModel({})).toBeUndefined();
    expect(await imageModel({ modelModes: { [IMAGE_ID]: "hidden" } })).toBeUndefined();
    expect(await imageModel({ modelModes: { [IMAGE_ID]: "enabled" } }))
        .toMatchObject({ provider: "openai", model: IMAGE_ID });

    // The deployment pays for an image whichever record names the model, so a model the user
    // added under a name of their own does not stand in for one the admin has not enabled.
    expect(await inGatewayUser(async user => {
      await user.addModel({ ...PROFILE, id: "my-image" },
          { provider: "openai", model: IMAGE_ID, apiToken: "" });
      expect((await user.listModels("image")).map(model => model.id)).toEqual(["my-image"]);
      return (await user.getChatContext(ENABLED_ID)).aiModel?.imageModel;
    }, { addedProviders: ["openai"] })).toBeUndefined();
  });

  // Chats and spawners take the language models, which no decision model can serve.
  it("lists decision models apart from language models", () => inGatewayUser(async user => {
    await user.addModel({ ...PROFILE, id: "my-clef" },
        { provider: "cloudflare", model: "@cf/cloudflare/clef", apiToken: "" });

    const decisionIds = [
      "@cf/cloudflare/clef-2", "@cf/cloudflare/clef", "@cf/cloudflare/clef-flash", "my-clef",
    ];
    expect((await user.listModels("decision")).map(model => model.id)).toEqual(decisionIds);
    const languageIds = await listedIds(user);
    expect(languageIds).toContain("@cf/zai-org/glm-5.3");
    expect(languageIds.filter(id => decisionIds.includes(id))).toEqual([]);
  }, { addedProviders: ["cloudflare"] }));

  it("refuses a model that can't chat wherever a chat would run on it, but not for a model binding",
      () => inGatewayUser(async user => {
    const CLEF = "@cf/cloudflare/clef";
    await user.addModel({ ...PROFILE, id: "my-image", name: "My Image" },
        { provider: "openai", model: "gpt-image-2.6-sunburst", apiToken: "" });
    for (const [id, name] of [[CLEF, "Clef (Workers AI)"], ["my-image", "My Image"]] as const) {
      const refusal = new Error(`The "${name}" model can't chat. Choose another model.`);
      await expect(user.getChatContext(id)).rejects.toThrow(refusal);
      await expect(user.setPreferredModel(id)).rejects.toThrow(refusal);
      await expect(user.setQuickModel(id)).rejects.toThrow(refusal);
      expect((await user.getBindingModel(id)).aiModel.profile.id).toBe(id);
    }
    await expect(user.getBindingModel("nope")).rejects.toThrow(new Error("No such model: nope"));

    // One chosen before it was refused reads back as none.
    (user as unknown as { storage: { quickModel: { put(id: string): void } } })
        .storage.quickModel.put(CLEF);
    expect(await user.getQuickModel()).toBeNull();
  }, { addedProviders: ["cloudflare", "openai"] }));

  it("skips the fallback quick model when an admin disables it, even if Workers AI is off", async () => {
    const addedGemma = [{
      provider: "cloudflare" as const,
      id: "@cf/google/gemma-4-26b-a4b-it",
      name: "Gemma 4 26B",
      contextWindow: 256000,
    }];
    const disabledMode = { "@cf/google/gemma-4-26b-a4b-it": "disabled" as const };
    await inGatewayUser(async user => {
      expect((await user.getChatContext(null)).quickModel).toBeUndefined();
    }, { addedProviders: ["cloudflare"], addedModels: addedGemma, modelModes: disabledMode });
    // Turning Workers AI back off drops its models from GatewayModels.get(), but the stored
    // disabled override must still block the quick-model fallback.
    await inGatewayUser(async user => {
      expect((await user.getChatContext(null)).quickModel).toBeUndefined();
    }, { addedProviders: [], addedModels: addedGemma, modelModes: disabledMode });
  });
});
