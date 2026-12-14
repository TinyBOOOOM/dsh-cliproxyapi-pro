// CPA normalized plugin/declarative quota-fetch probe.
import { QuotaError, isObj, text, firstText } from "../helpers.js";
import { managementApiOf, pluginQuotaPath } from "../management.js";
import { parsePluginQuota } from "../parsers.js";

/** The CPA quota plugin v8 names for a credential (`quota_plugin_id`); "" when none. */
export function quotaPluginId(entry) {
  return text(firstText(entry?.quota_plugin_id, entry?.quotaPluginId));
}

export function createPluginProbe({ management }) {
  /**
   * CPA plugin / declarative quota. v8: POST /v8/management/plugins/<quota_plugin_id>/quota
   * (v8 only serves plugin quota routes; declarative quota_probe is v0-only).
   * v0: POST /v0/management/quota/fetch. Both answer CPA's normalized QuotaFetchResponse.
   */
  async function pluginProbe(ctx, entry, authIndex) {
    const api = managementApiOf(ctx);
    let body;
    if (api.version === "v8") {
      const pluginId = quotaPluginId(entry);
      if (pluginId === "") throw new QuotaError("unsupported");
      body = await management(ctx, pluginQuotaPath(pluginId), { method: "POST", body: { auth_index: authIndex } });
    } else {
      const provider = text(firstText(entry.quota_provider, entry.quotaProvider, entry.provider, entry.type));
      body = await management(ctx, api.quotaFetch, {
        method: "POST",
        body: { auth_index: authIndex, ...(provider === "" ? {} : { provider }) },
      });
    }
    if (!isObj(body)) throw new QuotaError("invalid-response");
    return parsePluginQuota(body);
  }

  return pluginProbe;
}
