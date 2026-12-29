// Cross-import public API of the notification entity for the channel slice (FSD @x notation):
// losing access hides the names in the loaded rows and rereads the open center (UL-1043).
export {
  dropNotificationsOfChannels,
  dropNotificationsOfProject,
} from '../model/notification-events';
