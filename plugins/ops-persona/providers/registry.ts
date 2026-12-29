import {
  type PersonaEnvOptions,
  type PersonaEnvSource,
  resolvePersonaEnvWithSource,
} from "../env.ts";
import { ToolError } from "../lib/core/schema-helpers.ts";
import type { AvatarProvider, AvatarProviderId, VoiceProvider, VoiceProviderId } from "../types.ts";
import { createElevenLabsProvider } from "./elevenlabs.ts";
import { createHeyGenProvider } from "./heygen.ts";
import { createLocalAvatarProvider, createLocalVoiceProvider } from "./local-http.ts";
import { createTavusProvider } from "./tavus.ts";

export function getVoiceProvider(
  id: VoiceProviderId,
  fetchImpl?: typeof fetch,
  envOpts?: PersonaEnvOptions,
): VoiceProvider {
  switch (id) {
    case "elevenlabs":
      return createElevenLabsProvider(fetchImpl, undefined, envOpts);
    case "local-http":
      return createLocalVoiceProvider(fetchImpl, undefined, envOpts);
    default:
      throw new ToolError(`unsupported voice provider "${String(id)}"`);
  }
}

export function getAvatarProvider(
  id: AvatarProviderId,
  fetchImpl?: typeof fetch,
  envOpts?: PersonaEnvOptions,
): AvatarProvider {
  switch (id) {
    case "heygen":
      return createHeyGenProvider(fetchImpl, undefined, envOpts);
    case "tavus":
      return createTavusProvider(fetchImpl, undefined, envOpts);
    case "local-http":
      return createLocalAvatarProvider(fetchImpl, undefined, envOpts);
    default:
      throw new ToolError(`unsupported avatar provider "${String(id)}"`);
  }
}

export function providerReadiness(envOpts?: PersonaEnvOptions): {
  voice: Record<VoiceProviderId, { configured: boolean; envVar: string; source: PersonaEnvSource }>;
  avatar: Record<
    AvatarProviderId,
    {
      configured: boolean;
      envVar: string;
      source: PersonaEnvSource;
      capabilities: AvatarProvider["capabilities"];
    }
  >;
} {
  const eleven = createElevenLabsProvider(undefined, undefined, envOpts);
  const localVoice = createLocalVoiceProvider(undefined, undefined, envOpts);
  const heygen = createHeyGenProvider(undefined, undefined, envOpts);
  const tavus = createTavusProvider(undefined, undefined, envOpts);
  const localAvatar = createLocalAvatarProvider(undefined, undefined, envOpts);

  const elevenSource = resolvePersonaEnvWithSource("ELEVENLABS_API_KEY", envOpts).source;
  const heygenSource = resolvePersonaEnvWithSource("HEYGEN_API_KEY", envOpts).source;
  const tavusSource = resolvePersonaEnvWithSource("TAVUS_API_KEY", envOpts).source;
  const localConfigured = localVoice.isConfigured();
  const localSource = localConfigured
    ? resolvePersonaEnvWithSource("OPS_PERSONA_LOCAL_URL", envOpts).source
    : "none";

  return {
    voice: {
      elevenlabs: {
        configured: eleven.isConfigured(),
        envVar: "ELEVENLABS_API_KEY",
        source: elevenSource,
      },
      "local-http": {
        configured: localConfigured,
        envVar: "OPS_PERSONA_LOCAL_URL",
        source: localSource,
      },
    },
    avatar: {
      heygen: {
        configured: heygen.isConfigured(),
        envVar: "HEYGEN_API_KEY",
        source: heygenSource,
        capabilities: heygen.capabilities,
      },
      tavus: {
        configured: tavus.isConfigured(),
        envVar: "TAVUS_API_KEY",
        source: tavusSource,
        capabilities: tavus.capabilities,
      },
      "local-http": {
        configured: localAvatar.isConfigured(),
        envVar: "OPS_PERSONA_LOCAL_URL",
        source: localSource,
        capabilities: localAvatar.capabilities,
      },
    },
  };
}
