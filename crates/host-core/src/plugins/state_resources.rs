use super::*;

/// One non-directory resource provider declared by an enabled plugin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DeclaredStateResourceProvider {
    pub key: String,
    pub plugin_id: String,
    pub provider_id: String,
    pub title: String,
    pub capabilities: Vec<String>,
}

pub(crate) fn state_resource_provider_key(plugin_id: &str, provider_id: &str) -> String {
    format!("plugin:{plugin_id}:{provider_id}")
}

impl PluginManager {
    /// Declared providers from enabled plugin manifests, read fresh so a
    /// manifest reload changes the catalog without mutating persisted rows.
    pub(crate) fn declared_state_resource_providers(&self) -> Vec<DeclaredStateResourceProvider> {
        let mut out = Vec::new();
        for plugin in self.runtime.iter().filter(|plugin| plugin.enabled) {
            let Some(path) = plugin.path.as_deref() else {
                continue;
            };
            let Ok(manifest) = Self::read_manifest(Path::new(path)) else {
                continue;
            };
            if !manifest
                .permissions
                .iter()
                .any(|permission| permission == "state.resourceProvider")
            {
                continue;
            }
            let Some(entries) = manifest
                .contributes
                .as_ref()
                .and_then(Value::as_object)
                .and_then(|map| map.get("stateResourceProviders"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            for entry in entries {
                let Some(obj) = entry.as_object() else {
                    continue;
                };
                let Some(provider_id) = obj.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let Some(title) = obj.get("title").and_then(Value::as_str) else {
                    continue;
                };
                let Some(capabilities) =
                    obj.get("capabilities")
                        .and_then(Value::as_array)
                        .map(|values| {
                            values
                                .iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect::<Vec<_>>()
                        })
                else {
                    continue;
                };
                out.push(DeclaredStateResourceProvider {
                    key: state_resource_provider_key(&manifest.id, provider_id),
                    plugin_id: manifest.id.clone(),
                    provider_id: provider_id.to_string(),
                    title: title.to_string(),
                    capabilities,
                });
            }
        }
        out
    }
}
