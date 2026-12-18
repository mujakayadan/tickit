import { ToolError } from "../lib/core/schema-helpers.ts";
import type { AvatarProvider, AvatarProviderId, VoiceProvider, VoiceProviderId } from "../types.ts";
import { createElevenLabsProvider } from "./elevenlabs.ts";
import { createHeyGenProvider } from "./heygen.ts";
import { createLocalAvatarProvider, createLocalVoiceProvider } from "./local-http.ts";
import { createTavusProvider } from "./tavus.ts";

export function getVoiceProvider(id: VoiceProviderId, fetchImpl?: typeof fetch): VoiceProvider {
  switch (id) {
    case "elevenlabs":
      return createElevenLabsProvider(fetchImpl);
    case "local-http":
      return createLocalVoiceProvider(fetchImpl);
    default:
      throw new ToolError(`unsupported voice provider "${String(id)}"`);
  }
}

export function getAvatarProvider(id: AvatarProviderId, fetchImpl?: typeof fetch): AvatarProvider {
  switch (id) {
    case "heygen":
      return createHeyGenProvider(fetchImpl);
    case "tavus":
      return createTavusProvider(fetchImpl);
    case "local-http":
      return createLocalAvatarProvider(fetchImpl);
    default:
      throw new ToolError(`unsupported avatar provider "${String(id)}"`);
  }
}

export function providerReadiness(): {
  voice: Record<VoiceProviderId, { configured: boolean; envVar: string }>;
  avatar: Record<
    AvatarProviderId,
    {
      configured: boolean;
      envVar: string;
      capabilities: AvatarProvider["capabilities"];
    }
  >;
} {
  const eleven = createElevenLabsProvider();
  const localVoice = createLocalVoiceProvider();
  const heygen = createHeyGenProvider();
  const tavus = createTavusProvider();
  const localAvatar = createLocalAvatarProvider();

  return {
    voice: {
      elevenlabs: {
        configured: eleven.isConfigured(),
        envVar: "ELEVENLABS_API_KEY",
      },
      "local-http": {
        configured: localVoice.isConfigured(),
        envVar: "OPS_PERSONA_LOCAL_URL",
      },
    },
    avatar: {
      heygen: {
        configured: heygen.isConfigured(),
        envVar: "HEYGEN_API_KEY",
        capabilities: heygen.capabilities,
      },
      tavus: {
        configured: tavus.isConfigured(),
        envVar: "TAVUS_API_KEY",
        capabilities: tavus.capabilities,
      },
      "local-http": {
        configured: localAvatar.isConfigured(),
        envVar: "OPS_PERSONA_LOCAL_URL",
        capabilities: localAvatar.capabilities,
      },
    },
  };
}
