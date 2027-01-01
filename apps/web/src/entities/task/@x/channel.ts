// Cross-import public API of the task entity for the channel slice (FSD @x notation):
// losing a project also clears the cached task mentions of its messages (UL-571).
export { taskMentionKeys } from '../api/task-mentions';
// Losing a channel may mean losing the project's repository with it (UL-333).
export { dropTaskPullRequests } from '../api/task-pull-requests';
// A card names the message its task came from and those linked to it (UL-884).
export { dropTaskSources } from '../api/task-sources';
// A card is not read again over an own change that is on its way (UL-1123).
export { isTaskBeingChanged } from '../api/refresh-task-query';
