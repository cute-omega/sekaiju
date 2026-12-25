use anyhow::{anyhow, bail, Result};
use serde_json::{Map, Value};

use super::{array_of, is_contrib_id, require_permission, PluginManifest};

pub(crate) const MAX_STATE_RESOURCE_PROVIDERS_PER_PLUGIN: usize = 8;
pub(crate) const STATE_RESOURCE_PROVIDER_CAPABILITIES: [&str; 4] =
    ["capture", "diff", "restore", "classify"];

pub(super) fn validate(map: &Map<String, Value>, manifest: &PluginManifest) -> Result<()> {
    let Some(providers) = map.get("stateResourceProviders") else {
        return Ok(());
    };
    let entries = array_of(providers, "contributes.stateResourceProviders")?;
    if entries.is_empty() {
        return Ok(());
    }
    require_permission(
        manifest,
        "state.resourceProvider",
        "state resource providers",
    )?;
    if entries.len() > MAX_STATE_RESOURCE_PROVIDERS_PER_PLUGIN {
        bail!(
            "PLUGIN_INVALID: contributes.stateResourceProviders allows at most {MAX_STATE_RESOURCE_PROVIDERS_PER_PLUGIN} entries"
        );
    }
    let mut seen: Vec<&str> = Vec::new();
    for entry in entries {
        let obj = entry.as_object().ok_or_else(|| {
            anyhow!("PLUGIN_INVALID: contributes.stateResourceProviders entry must be an object")
        })?;
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| is_contrib_id(id))
            .ok_or_else(|| {
                anyhow!("PLUGIN_INVALID: state resource provider id is missing or invalid")
            })?;
        if seen.contains(&id) {
            bail!("PLUGIN_INVALID: duplicate state resource provider id {id}");
        }
        seen.push(id);
        if obj
            .get("title")
            .and_then(Value::as_str)
            .map(|title| title.trim().is_empty())
            .unwrap_or(true)
        {
            bail!("PLUGIN_INVALID: state resource provider {id} requires a title");
        }
        let Some(capabilities) = obj.get("capabilities") else {
            bail!("PLUGIN_INVALID: state resource provider {id} requires capabilities");
        };
        let capabilities = array_of(capabilities, "contributes.stateResourceProviders.capabilities")?;
        if capabilities.is_empty() {
            bail!("PLUGIN_INVALID: state resource provider {id} requires capabilities");
        }
        let mut seen_capabilities: Vec<&str> = Vec::new();
        for capability in capabilities {
            let capability = capability.as_str().ok_or_else(|| {
                anyhow!(
                    "PLUGIN_INVALID: state resource provider {id} capabilities must be strings"
                )
            })?;
            if !STATE_RESOURCE_PROVIDER_CAPABILITIES.contains(&capability) {
                bail!(
                    "PLUGIN_INVALID: state resource provider {id} has unsupported capability {capability}"
                );
            }
            if seen_capabilities.contains(&capability) {
                bail!(
                    "PLUGIN_INVALID: state resource provider {id} declares capability {capability} twice"
                );
            }
            seen_capabilities.push(capability);
        }
    }
    Ok(())
}
