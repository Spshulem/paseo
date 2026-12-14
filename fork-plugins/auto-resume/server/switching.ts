// How this host switches a chat's provider. Two daemon generations exist:
//  - "upstream": `agent.provider.switch.request` (features.providerSwitching), client method
//    `switchAgentProvider`. The switch starts a turn on the new provider with a required prompt.
//  - "fork": 0.18 fork `setAgentModel(id, model, provider)` (features.agentProviderSwitch). The
//    chat is left idle on the new provider.
export type SwitchKind = "upstream" | "fork";

export function chooseSwitch(
  features: unknown,
  client: { switchAgentProvider?: unknown; setAgentModel?: unknown },
): { kind: SwitchKind } | { unsupported: string } {
  const advertised = (name: string) =>
    typeof features === "object" &&
    features !== null &&
    name in features &&
    (features as Record<string, unknown>)[name] === true;
  if (advertised("providerSwitching")) {
    if (typeof client.switchAgentProvider !== "function")
      return {
        unsupported:
          "The Paseo SDK in this plugin's sdkRoot is too old to switch providers. Point sdkRoot at the host's current install.",
      };
    return { kind: "upstream" };
  }
  if (advertised("agentProviderSwitch")) {
    // An older SDK silently drops the third argument and would change the model on the same
    // provider instead of switching.
    if (
      typeof client.setAgentModel !== "function" ||
      !String(client.setAgentModel).includes("switchToProvider")
    )
      return {
        unsupported:
          "The Paseo SDK in this plugin's sdkRoot is too old to switch providers. Point sdkRoot at a 0.18 or newer install.",
      };
    return { kind: "fork" };
  }
  return { unsupported: "This Paseo host does not support switching a chat's provider." };
}
