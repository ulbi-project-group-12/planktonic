/** What `includeBlocked` does, for the API document of the three member lists (UL-1106). */
export const BLOCKED_MEMBERS_NOTE =
  'Members whose account is blocked are not listed. With `includeBlocked=true` a caller who may ' +
  'remove them gets them too, with `blocked: true`; for anybody else the parameter changes nothing. ' +
  'In the workspace list an admin also gets a blocked owner, whom they cannot remove.';
