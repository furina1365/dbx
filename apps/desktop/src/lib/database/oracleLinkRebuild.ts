import { createOracleDatabaseLinkSql, dropOracleDatabaseLinkSql, oracleDatabaseLinkAlterPrivilege, type OracleDatabaseLink } from "./oracleDatabaseLinks";

function rebuildPrivileges(link: OracleDatabaseLink) {
  return link.owner === "PUBLIC" ? ["CREATE PUBLIC DATABASE LINK", "DROP PUBLIC DATABASE LINK"] : ["CREATE DATABASE LINK"];
}

function privilegeCount(privileges: string[]) {
  return `(SELECT COUNT(DISTINCT PRIVILEGE) FROM SYS.SESSION_PRIVS WHERE PRIVILEGE IN ('${privileges.join("', '")}'))`;
}

export function oracleLinkPrivilegesSql(link: OracleDatabaseLink) {
  const required = rebuildPrivileges(link);
  return `SELECT SYS_CONTEXT('USERENV', 'SESSION_USER'),
    ${privilegeCount([oracleDatabaseLinkAlterPrivilege(link)])},
    CASE WHEN ${privilegeCount(required)} = ${required.length} THEN 1 ELSE 0 END FROM DUAL`;
}

export function canRebuildOracleLink(link: OracleDatabaseLink, user: string) {
  return !!user && (link.owner === user || link.owner === "PUBLIC") && link.canDrop !== false && !!link.created && !!link.username && !!link.host.trim() && !/["\0\r\n]/.test(link.username) && !/[\0\r\n]/.test(link.host);
}

function literal(value: string) {
  return `'${value.replaceAll("'", "''")}'`;
}

// Check the actual session immediately before DROP. An earlier capability
// probe may have used a different pooled session. Keep the password out of
// PL/SQL and never replay text returned by DBMS_METADATA.
export function oracleLinkRebuildPlan(link: OracleDatabaseLink, user: string, password: string) {
  if (!canRebuildOracleLink(link, user)) throw new Error("Unsupported database link");
  const passwordBytes = new TextEncoder().encode(password).length;
  if (passwordBytes > 1024) throw new Error("Oracle passwords cannot exceed 1024 bytes");
  const isPublic = link.owner === "PUBLIC";
  const input = { name: link.name, username: `"${link.username}"`, public: isPublic, host: link.host };
  const create = createOracleDatabaseLinkSql({ ...input, password });
  const maskedCreate = createOracleDatabaseLinkSql({ ...input, password: "***" });
  const drop = dropOracleDatabaseLinkSql(link);
  const required = rebuildPrivileges(link);
  const check = `DECLARE
  l_link SYS.ALL_DB_LINKS%ROWTYPE;
  l_count NUMBER;
  l_ddl CLOB;
BEGIN
  $IF DBMS_DB_VERSION.VERSION < 23 $THEN
    IF ${passwordBytes} > 30 THEN RAISE NO_DATA_FOUND; END IF;
  $END
  SELECT * INTO l_link FROM SYS.ALL_DB_LINKS
   WHERE OWNER = ${literal(link.owner)} AND DB_LINK = ${literal(link.name)}
     AND USERNAME = ${literal(link.username)} AND HOST = ${literal(link.host)}
     AND TO_CHAR(CREATED, 'YYYY-MM-DD HH24:MI:SS') = ${literal(link.created)}
     AND SYS_CONTEXT('USERENV','SESSION_USER') = ${literal(user)}
     AND SYS_CONTEXT('USERENV','CURRENT_SCHEMA') = ${literal(user)}
     AND (INSTR(DB_LINK, '.') > 0 OR SYS_CONTEXT('USERENV','DB_DOMAIN') IS NULL)
     AND ${privilegeCount(required)} = ${required.length};
  $IF DBMS_DB_VERSION.VERSION > 12 OR (DBMS_DB_VERSION.VERSION = 12 AND DBMS_DB_VERSION.RELEASE >= 2) $THEN
    IF NVL(l_link.hidden, 'YES') <> 'NO' THEN RAISE NO_DATA_FOUND; END IF;
  $END
  $IF DBMS_DB_VERSION.VERSION >= 18 $THEN
    IF NVL(l_link.shard_internal, 'YES') <> 'NO' THEN RAISE NO_DATA_FOUND; END IF;
  $END
  $IF DBMS_DB_VERSION.VERSION >= 19 $THEN
    IF NVL(l_link.intra_cdb, 'YES') <> 'NO' THEN RAISE NO_DATA_FOUND; END IF;
  $END
  $IF DBMS_DB_VERSION.VERSION >= 21 $THEN
    IF l_link.credential_name IS NOT NULL THEN RAISE NO_DATA_FOUND; END IF;
  $END
  SELECT COUNT(*) INTO l_count FROM SYS.ALL_DB_LINKS WHERE DB_LINK = l_link.db_link AND OWNER <> l_link.owner;
  IF l_count <> 0 THEN RAISE NO_DATA_FOUND; END IF;
  l_ddl := SYS.DBMS_METADATA.GET_DDL('DB_LINK', l_link.db_link, l_link.owner);
  IF l_ddl IS NULL OR NOT REGEXP_LIKE(l_ddl, '^[[:space:]]*CREATE[[:space:]]+${isPublic ? "PUBLIC[[:space:]]+" : ""}DATABASE[[:space:]]+LINK[[:space:]]+', 'i') THEN
    RAISE NO_DATA_FOUND;
  END IF;`;
  const finish = `
EXCEPTION WHEN NO_DATA_FOUND THEN
  RAISE_APPLICATION_ERROR(-20001, 'DBX_LINK_PRECONDITION_FAILED');
END;`;
  const guardedDrop = `${check}\n  EXECUTE IMMEDIATE ${literal(drop)};${finish}`;
  return { preflight: check + finish, guardedDrop, create, maskedCreate, preview: `${drop};\n${maskedCreate};` };
}
