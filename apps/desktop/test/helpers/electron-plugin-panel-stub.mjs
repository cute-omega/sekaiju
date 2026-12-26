export function applyPluginEgressPolicy() {}
export function pluginSessionPartition(pluginId) {
  return `persist:pi-plugin-${pluginId}`;
}
