<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useConnectionStore } from "@/stores/connectionStore";
import * as api from "@/lib/backend/api";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import {
  alterOracleDatabaseLinkSql,
  createOracleDatabaseLinkSql,
  createOceanBaseDatabaseLinkSql,
  dropOracleDatabaseLinkSql,
  isOracleLinkPrivilegeError,
  oracleDatabaseLinkAlterPrivilege,
  redactOracleDatabaseLinkError,
  testOracleDatabaseLinkSql,
  type OracleDatabaseLink,
} from "@/lib/database/oracleDatabaseLinks";
import { canRebuildOracleLink, oracleLinkPrivilegesSql, oracleLinkRebuildPlan } from "@/lib/database/oracleLinkRebuild";
import { formatError } from "@/lib/backend/errorUtils";
import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
const props = defineProps<{ open: boolean; connectionId: string; database: string; name?: string; owner?: string }>();
const emit = defineEmits<{ "update:open": [boolean]; changed: [] }>();
const { t } = useI18n();
const store = useConnectionStore();
const connectionIdentity = computed(() => {
  const config = store.getConfig(props.connectionId);
  return config && connectionConfigFingerprint(config);
});
const oceanbase = computed(() => effectiveDatabaseTypeForConnection(store.getConfig(props.connectionId)) === "oceanbase-oracle");
const tenant = ref("");
const protocol = ref<"OB" | "OCI">("OB");
const cluster = ref("");
const links = ref<OracleDatabaseLink[]>([]);
const sessionUser = ref("");
const selected = ref<OracleDatabaseLink>();
const search = ref("");
const busy = ref(false);
const message = ref("");
const error = ref("");
const alterFailure = ref<{ privilege: string; hint: string; canRebuild?: boolean }>();
const rebuild = ref<{ preview: string; confirmation: string; failed: boolean }>();
const mode = ref<"create" | "alter" | "drop" | "">("");
const linkName = ref("");
const username = ref("");
const password = ref("");
const host = ref("");
const publicLink = ref(false);
const filtered = computed(() => links.value.filter((link) => `${link.name} ${link.owner} ${link.username} ${link.host}`.toLowerCase().includes(search.value.toLowerCase())));
const selectedIsShadowed = computed(() => !oceanbase.value && selected.value?.owner === "PUBLIC" && links.value.some((link) => link.owner !== "PUBLIC" && link.name.toUpperCase() === selected.value?.name.toUpperCase()));
let revision = 0;
onBeforeUnmount(() => {
  ++revision;
});
watch(
  () => [props.open, props.connectionId, props.database, props.name, props.owner, connectionIdentity.value],
  () => {
    ++revision;
    resetForm();
    selected.value = undefined;
    links.value = [];
    sessionUser.value = "";
    busy.value = false;
    message.value = "";
    if (props.open) void reload(props);
  },
  { immediate: true, flush: "sync" },
);
async function reload(target: { name?: string; owner?: string } | undefined = selected.value) {
  if (!props.open) return;
  const connectionId = props.connectionId,
    database = props.database;
  const requested = ++revision;
  busy.value = true;
  error.value = "";
  try {
    const result = await store.listOracleDatabaseLinks(connectionId, database);
    if (requested !== revision) return;
    const identity = await api.executeQuery(connectionId, database, "SELECT SYS_CONTEXT('USERENV', 'SESSION_USER') FROM DUAL", undefined, undefined, { maxRows: 1, timeoutSecs: 15 });
    if (requested !== revision) return;
    sessionUser.value = String(identity.rows[0]?.[0] || "");
    links.value = result;
    selected.value = target && result.find((link) => link.name === target.name && link.owner === target.owner);
  } catch (e) {
    if (requested === revision) error.value = String(e);
  } finally {
    if (requested === revision) busy.value = false;
  }
}
function pickLink(link: OracleDatabaseLink) {
  if (busy.value || mode.value) return;
  selected.value = link;
  error.value = "";
  message.value = "";
}
function resetForm() {
  mode.value = "";
  password.value = "";
  error.value = "";
  alterFailure.value = undefined;
  rebuild.value = undefined;
}
function copyLink() {
  const link = selected.value;
  if (!link || oceanbase.value || busy.value || (mode.value && !alterFailure.value) || !sessionUser.value) return;
  resetForm();
  begin("create");
  // Metadata already contains the exact username. The create form folds bare
  // input to uppercase, so quote names that must survive that conversion.
  const user = link.username ?? "";
  username.value = !user || /^[A-Z][A-Z0-9_$#]*$/.test(user) ? user : '"' + user.replaceAll('"', '""') + '"';
  host.value = link.host ?? "";
}
async function diagnoseAlterFailure(link: OracleDatabaseLink) {
  const privilege = oracleDatabaseLinkAlterPrivilege(link);
  alterFailure.value = { privilege, hint: "databaseLinks.alterPrivilegeUnknown" };
  // Keep the probe advisory. A pooled connection can have different enabled
  // roles, and a late reply belongs only to this failed submission.
  const failure = alterFailure.value;
  const sql = oracleLinkPrivilegesSql(link);
  try {
    const result = await api.executeQuery(props.connectionId, props.database, sql, sessionUser.value, undefined, { maxRows: 1, timeoutSecs: 5 });
    if (failure !== alterFailure.value || result.execution_error || result.rows[0]?.[0] !== sessionUser.value) return;
    const count = String(result.rows[0][1]);
    if (count === "0") failure.hint = "databaseLinks.alterPrivilegeMissing";
    if (count === "1") failure.hint = "databaseLinks.alterPrivilegePresent";
    failure.canRebuild = count === "0" && String(result.rows[0][2]) === "1" && store.getConfig(props.connectionId)?.db_type === "oracle" && canRebuildOracleLink(link, sessionUser.value);
  } catch {
    // A dictionary read failure must not replace the original Oracle error.
  }
}
async function prepareRebuild() {
  const link = selected.value;
  if (!link || busy.value || !props.open || oceanbase.value || mode.value !== "alter" || !alterFailure.value?.canRebuild) return;
  const requested = revision;
  busy.value = true;
  try {
    const plan = oracleLinkRebuildPlan(link, sessionUser.value, password.value);
    const result = await api.executeOracleSessionBatch(props.connectionId, props.database, [plan.preflight], sessionUser.value);
    if (requested !== revision) return;
    if (result.execution_error) throw result.error;
    rebuild.value = { preview: plan.preview, confirmation: "", failed: false };
    alterFailure.value = undefined;
    error.value = "";
  } catch {
    if (requested === revision) error.value = t("databaseLinks.rebuildUnavailable");
  } finally {
    if (requested === revision) busy.value = false;
  }
}

async function rebuildLink() {
  const draft = rebuild.value,
    link = selected.value;
  if (!draft || draft.failed || !link || draft.confirmation !== link.name || mode.value !== "alter" || oceanbase.value || !sessionUser.value || busy.value || !props.open) return;
  const requested = revision,
    connectionId = props.connectionId,
    database = props.database,
    user = sessionUser.value,
    secret = password.value;
  let dispatched = false;
  busy.value = true;
  error.value = "";
  try {
    const connection = store.getConfig(connectionId);
    if (connection?.db_type !== "oracle") throw new Error("Database link target changed");
    const plan = oracleLinkRebuildPlan(link, user, secret);
    const result = await executeWithProductionSqlGuard({
      connection,
      database,
      source: t("tree.databaseLinks"),
      sql: plan.preview,
      execute: () => {
        if (requested !== revision || !props.open || draft !== rebuild.value || plan.preview !== draft.preview) throw new Error("Database link target changed");
        // One dispatch and one confirmation. Oracle commits DDL independently.
        dispatched = true;
        return api.executeOracleSessionBatch(connectionId, database, [plan.guardedDrop, plan.create], user);
      },
    });
    if (requested !== revision || !dispatched) return;
    if (!result || result.execution_error) throw result?.error;
    resetForm();
    message.value = t("databaseLinks.saved");
    emit("changed");
    await reload();
  } catch (e) {
    if (requested !== revision) return;
    if (!dispatched) {
      error.value = redactOracleDatabaseLinkError(e, secret);
      return;
    }
    // Neither a transport error nor a failed batch proves the old link is
    // still there. Never offer to replay DROP after losing the receipt.
    password.value = "";
    draft.failed = true;
    draft.preview = oracleLinkRebuildPlan(link, user, "***").maskedCreate;
    selected.value = undefined;
    emit("changed");
    await reload();
  } finally {
    if (requested === revision) busy.value = false;
  }
}
function begin(next: "create" | "alter" | "drop") {
  if (mode.value || busy.value || !sessionUser.value || !props.open || (next === "alter" && oceanbase.value)) return;
  mode.value = next;
  password.value = "";
  error.value = "";
  message.value = "";
  if (next === "create") {
    linkName.value = "";
    username.value = "";
    host.value = "";
    publicLink.value = false;
    tenant.value = "";
    protocol.value = "OB";
    cluster.value = "";
  }
}
async function execute(sql: string) {
  if (!sessionUser.value) throw new Error("Unable to determine the Oracle session user");
  const connectionId = props.connectionId,
    database = props.database,
    schema = sessionUser.value,
    requested = revision;
  const result = await executeWithProductionSqlGuard({
    connection: store.getConfig(connectionId),
    database,
    sql: password.value ? sql.replaceAll(`IDENTIFIED BY "${password.value}"`, 'IDENTIFIED BY "***"') : sql,
    source: t("tree.databaseLinks"),
    execute: () => {
      if (requested !== revision || !props.open) throw new Error("Database link target changed");
      return api.executeQuery(connectionId, database, sql, schema, undefined, { maxRows: 1, timeoutSecs: 15 });
    },
  });
  if (result?.execution_error) throw result.error ?? new Error(String(result.rows[0]?.[0] || t("common.failed")));
  return result;
}
async function save() {
  if (busy.value || !props.open || !sessionUser.value) return;
  if (rebuild.value) return rebuildLink();
  const requested = revision,
    secret = password.value;
  busy.value = true;
  error.value = "";
  alterFailure.value = undefined;
  try {
    const sql =
      mode.value === "create"
        ? oceanbase.value
          ? createOceanBaseDatabaseLinkSql({ name: linkName.value.trim(), username: username.value.trim(), password: password.value, host: host.value, public: publicLink.value, tenant: tenant.value, protocol: protocol.value, cluster: protocol.value === "OB" ? cluster.value : undefined })
          : createOracleDatabaseLinkSql({ name: linkName.value.trim(), username: username.value.trim(), password: password.value, host: host.value, public: publicLink.value })
        : mode.value === "alter" && selected.value && !oceanbase.value
          ? alterOracleDatabaseLinkSql(selected.value, password.value)
          : mode.value === "drop" && selected.value
            ? dropOracleDatabaseLinkSql(selected.value, oceanbase.value ? "oceanbase-oracle" : "oracle")
            : "";
    if (!sql) return;
    const result = await execute(sql);
    if (requested !== revision || result === undefined) return;
    // Never leave Test pointing at the original after creating a replacement.
    // If Oracle expanded the name with a domain, require an explicit selection.
    const created = mode.value === "create" && !oceanbase.value ? { name: linkName.value.trim().toUpperCase(), owner: publicLink.value ? "PUBLIC" : sessionUser.value } : undefined;
    if (created) selected.value = undefined;
    resetForm();
    message.value = t("databaseLinks.saved");
    emit("changed");
    await reload(created);
  } catch (e) {
    if (requested !== revision) return;
    error.value = redactOracleDatabaseLinkError(e, secret);
    if (mode.value === "alter" && selected.value && !oceanbase.value && isOracleLinkPrivilegeError(e)) void diagnoseAlterFailure(selected.value);
  } finally {
    if (requested === revision) busy.value = false;
  }
}
async function test() {
  if (!selected.value || busy.value || selectedIsShadowed.value || !props.open) return;
  const requested = revision;
  busy.value = true;
  error.value = "";
  message.value = "";
  try {
    const result = await execute(testOracleDatabaseLinkSql(selected.value, oceanbase.value ? "oceanbase-oracle" : "oracle"));
    if (requested !== revision || result === undefined) return;
    message.value = t("databaseLinks.testSuccess");
  } catch (e) {
    if (requested === revision) error.value = formatError(e);
  } finally {
    if (requested === revision) busy.value = false;
  }
}
</script>

<template>
  <Dialog :open="open" @update:open="!mode && emit('update:open', $event)">
    <DialogContent class="sm:max-w-4xl max-h-[85vh] overflow-y-auto" :show-close-button="!mode" @interact-outside="mode && $event.preventDefault()" @escape-key-down="mode && $event.preventDefault()">
      <DialogHeader
        ><DialogTitle>{{ t("tree.databaseLinks") }}</DialogTitle></DialogHeader
      >
      <div class="flex gap-2">
        <Input v-model="search" :placeholder="t('databaseLinks.search')" :aria-label="t('databaseLinks.search')" />
        <Button variant="outline" :disabled="busy || !!mode" @click="reload()">{{ t("common.refresh") }}</Button>
        <Button :disabled="busy || !!mode || !sessionUser" @click="begin('create')">{{ t("databaseLinks.create") }}</Button>
      </div>
      <div class="max-h-64 overflow-auto border rounded-md">
        <table class="w-full text-sm text-left">
          <thead class="sticky top-0 bg-muted">
            <tr>
              <th class="p-2">{{ t("databaseLinks.name") }}</th>
              <th class="p-2">{{ t("databaseLinks.owner") }}</th>
              <th class="p-2">{{ t("databaseLinks.username") }}</th>
              <th class="p-2">{{ t("databaseLinks.host") }}</th>
              <th class="p-2">{{ t("objects.createdAt") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="link in filtered" :key="`${link.owner}:${link.name}`" :class="[selected === link ? 'bg-primary/15 text-primary font-semibold' : '', mode || busy ? '' : 'cursor-pointer hover:bg-primary/10']" :aria-selected="selected === link" @click="pickLink(link)">
              <td class="p-2">
                <button class="text-left" :disabled="busy || !!mode">{{ link.name }}</button>
              </td>
              <td class="p-2">{{ link.owner }}</td>
              <td class="p-2">{{ link.username || "—" }}</td>
              <td class="p-2 break-all">{{ link.host }}</td>
              <td class="p-2 whitespace-nowrap">{{ link.created || "—" }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="!busy && !filtered.length" class="p-4 text-sm text-muted-foreground">{{ t("databaseLinks.empty") }}</p>
      </div>
      <template v-if="selected && !mode">
        <p class="text-sm break-all">{{ selected.name }} · {{ selected.owner }}</p>
        <p v-if="selectedIsShadowed" class="text-sm text-muted-foreground">{{ t("databaseLinks.shadowed") }}</p>
        <p v-if="oceanbase && selected.canDrop === false" class="text-sm text-muted-foreground">{{ t("databaseLinks.oceanbaseSharedReadOnly") }}</p>
        <p v-if="oceanbase" class="text-sm text-muted-foreground">{{ t("databaseLinks.oceanbaseRecreateHint") }}</p>
        <div class="flex gap-2">
          <Button variant="outline" :disabled="busy || selectedIsShadowed" @click="test">{{ t("databaseLinks.test") }}</Button
          ><Button v-if="!oceanbase" variant="outline" :disabled="busy || !selected.username" @click="begin('alter')">{{ t("databaseLinks.alter") }}</Button
          ><Button v-if="!oceanbase" variant="outline" :disabled="busy || !sessionUser" @click="copyLink">{{ t("databaseLinks.copyLink") }}</Button>
          <Button variant="destructive" :disabled="busy || selected.canDrop === false" @click="begin('drop')">{{ t("common.delete") }}</Button>
        </div>
      </template>
      <form v-if="mode" class="space-y-3 border-t pt-3" @submit.prevent="save">
        <fieldset :disabled="busy" class="grid gap-3 sm:grid-cols-2">
          <template v-if="mode === 'create'">
            <label class="block text-sm">{{ t("databaseLinks.name") }}<Input v-model="linkName" required autocomplete="off" /></label>
            <label class="block text-sm">{{ t("databaseLinks.username") }}<Input v-model="username" required autocomplete="off" /></label>
            <label class="block text-sm">{{ t("databaseLinks.host") }}<Input v-model="host" required :placeholder="oceanbase ? 'host:2881 or host:1521/service' : '//host:1521/service'" autocomplete="off" /></label>
            <template v-if="oceanbase">
              <label class="block text-sm"
                >{{ t("databaseLinks.remoteProtocol")
                }}<select v-model="protocol" class="w-full rounded-md border p-2">
                  <option value="OB">OceanBase (OB)</option>
                  <option value="OCI">Oracle (OCI)</option>
                </select></label
              >
              <label v-if="protocol === 'OB'" class="block text-sm">{{ t("databaseLinks.remoteTenant") }}<Input v-model="tenant" required autocomplete="off" /></label>
              <label v-if="protocol === 'OB'" class="block text-sm">{{ t("databaseLinks.remoteCluster") }}<Input v-model="cluster" autocomplete="off" /></label>
            </template>
            <label class="flex items-center gap-2 text-sm"><input v-model="publicLink" type="checkbox" />{{ t(oceanbase ? "databaseLinks.oceanbasePublic" : "databaseLinks.public") }}</label>
          </template>
          <template v-if="rebuild">
            <p role="alert" class="sm:col-span-2 text-sm text-destructive">{{ rebuild.failed ? t("databaseLinks.rebuildFailed") : t("databaseLinks.rebuildConfirm", { name: selected?.name, owner: selected?.owner }) }}</p>
            <pre class="sm:col-span-2 whitespace-pre-wrap break-all rounded-md bg-muted p-2 text-xs">{{ rebuild.preview }}</pre>
            <label v-if="!rebuild.failed" class="block text-sm">{{ t("databaseLinks.name") }}<Input v-model="rebuild.confirmation" required autocomplete="off" /></label>
          </template>
          <p v-else-if="mode === 'alter'" class="text-sm">{{ t("databaseLinks.alterHint", { name: selected?.name }) }}</p>
          <label v-if="mode !== 'drop' && !rebuild?.failed" class="block text-sm">{{ t("databaseLinks.password") }}<Input v-model="password" type="password" required autocomplete="new-password" /></label>
          <p v-if="mode === 'drop'" class="text-sm">{{ t("databaseLinks.dropConfirm", { name: selected?.name, owner: selected?.owner }) }}</p>
        </fieldset>
        <div v-if="alterFailure" class="space-y-2 rounded-md bg-muted p-3 text-sm">
          <p role="status">{{ t(alterFailure.hint, { privilege: alterFailure.privilege }) }}</p>
          <Button v-if="alterFailure.canRebuild" type="button" variant="outline" :disabled="busy" @click="prepareRebuild">{{ t("databaseLinks.rebuild") }}…</Button>
          <p>{{ t("databaseLinks.alterCopyHint") }}</p>
          <Button type="button" variant="outline" :disabled="busy" @click="copyLink">{{ t("databaseLinks.copyLink") }}</Button>
        </div>
        <div class="flex flex-wrap items-center justify-end gap-2">
          <p v-if="error" role="alert" class="min-w-0 flex-auto basis-64 text-sm text-destructive whitespace-pre-wrap break-all">{{ error }}</p>
          <Button type="button" variant="outline" :disabled="busy" @click="resetForm">{{ t(rebuild?.failed ? "common.close" : "common.cancel") }}</Button>
          <Button v-if="!rebuild?.failed" type="submit" :disabled="busy || (!!rebuild && rebuild.confirmation !== selected?.name)" :variant="mode === 'drop' || rebuild ? 'destructive' : 'default'">{{ t(rebuild ? "databaseLinks.rebuild" : mode === "drop" ? "common.delete" : "common.save") }}</Button>
        </div>
      </form>
      <p v-if="busy" role="status" class="text-sm text-muted-foreground">{{ t("common.loading") }}</p>
      <p v-if="!mode && error" role="alert" class="text-sm text-destructive whitespace-pre-wrap break-all">{{ error }}</p>
      <p v-if="message" role="status" class="text-sm">{{ message }}</p>
    </DialogContent>
  </Dialog>
</template>
