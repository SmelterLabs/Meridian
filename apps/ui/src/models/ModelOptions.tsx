import { groupLocalModels, useLocalModels } from "./localModels";

/**
 * The `<option>`s of a model `<select>`. Models on a local server are grouped
 * under "Local · <server>" and carry their state word, so every select in the
 * app shows them the way the pickers do. Other models are listed as given.
 */
export function ModelOptions({ options }: { options: readonly { readonly id: string; readonly label: string }[] }) {
  const local = useLocalModels();
  const { other, local: servers } = groupLocalModels(options, (option) => option.id, local,
    (option) => (option as { local?: { endpointName?: string } }).local?.endpointName);
  return <>
    {other.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
    {servers.map((server) => (
      <optgroup key={server.serverName} label={`Local · ${server.serverName}${server.offline ? " · server offline" : ""}`}>
        {server.items.map(({ item, view }) => (
          <option key={item.id} value={item.id}>{server.offline ? item.label : `${item.label} · ${view.word}`}</option>
        ))}
      </optgroup>
    ))}
  </>;
}
