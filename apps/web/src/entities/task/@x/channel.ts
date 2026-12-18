// Cross-import public API of the task entity for the channel slice (FSD @x notation):
// losing a project also clears the cached task mentions of its messages (UL-571).
export { taskMentionKeys } from '../api/task-mentions';
