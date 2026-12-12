// There is no task list (DESIGN 2): old `/tasks` links land in Conversation.
import { Redirect } from 'expo-router';

export default function TasksRedirect() {
  return <Redirect href="/" />;
}
