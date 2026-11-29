/** A migrated expert's title is its raw id; hide that instead of showing an internal string. */
export function readIdentityTitle(
  title: string | null | undefined,
  entityId: string,
): string | null {
  return title === null || title === undefined || title === entityId ? null : title;
}
