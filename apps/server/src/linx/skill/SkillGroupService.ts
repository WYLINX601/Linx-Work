import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import { LinxSkillInputError } from "../persistence/Errors.ts";

import * as Effect from "effect/Effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { logicalKey } from "./UnifiedSkillDirectoryService.ts";

const invalid = (reason: string) => new LinxSkillInputError({ location: "group", reason });

export function skillGroups(sql: SqlClient) {
  const list = () => sql<{
    groupId: string;
    displayName: string;
    colorToken: string;
    sortOrder: number;
    memberCount: number;
  }>`
 SELECT g.group_id AS groupId,display_name AS displayName,color_token AS colorToken,
 sort_order AS sortOrder,count(a.logical_name_key) AS memberCount FROM skill_groups g
 LEFT JOIN skill_active_projections a ON g.group_id=a.group_id GROUP BY g.group_id ORDER BY sort_order,name_key`;
  const command = Effect.fn("SkillGroups.command")(function* (action: string, input: any) {
    if (action === "groups.list") return { groups: yield* list() };
    const id =
      action === "groups.create"
        ? yield* (yield* SecureRandom.SecureRandom).uuidV4()
        : input.groupId;
    const prior = (yield* list()).find((g) => g.groupId === id);
    if (!prior && action !== "groups.create" && !(action === "assignGroup" && id === null))
      return yield* invalid("SkillGroupMissing");
    if (action === "assignGroup") {
      for (const key of new Set<string>(input.logicalNameKeys)) {
        const changed =
          yield* sql`UPDATE skill_active_projections SET group_id=${id} WHERE logical_name_key=${key} RETURNING logical_name_key`;
        if (!changed.length) return yield* invalid("SkillMissing");
      }
    } else if (action === "groups.delete") {
      yield* sql`DELETE FROM skill_groups WHERE group_id=${id}`;
    } else if (action === "groups.create" || action === "groups.update") {
      const name = (input.displayName ?? prior?.displayName ?? "").trim().normalize("NFC");
      const key = logicalKey(name);
      const color = input.colorToken ?? prior?.colorToken ?? "blue";
      const sort = input.sortOrder ?? prior?.sortOrder ?? 0;
      if (
        !key ||
        !Number.isSafeInteger(sort) ||
        !["blue", "emerald", "violet", "amber", "rose", "teal", "gray"].includes(color)
      )
        return yield* invalid("InvalidSkillGroup");
      if ((yield* sql`SELECT 1 FROM skill_groups WHERE name_key=${key} AND group_id<>${id}`).length)
        return yield* invalid("DuplicateSkillGroupName");
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO skill_groups(group_id,name_key,display_name,color_token,sort_order,created_at,updated_at)
 VALUES(${id},${key},${name},${color},${sort},${now},${now})
 ON CONFLICT(group_id) DO UPDATE SET name_key=excluded.name_key,display_name=excluded.display_name,color_token=excluded.color_token,sort_order=excluded.sort_order,updated_at=excluded.updated_at`;
    } else return yield* invalid("UnknownSkillAction");
    const groups = yield* list();
    return { groupId: id, groups, ...groups.find((g) => g.groupId === id) };
  });
  return {
    list,
    command: (action: string, input: unknown) =>
      command(action, input).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
  };
}
