// Route compatibility alias: Conversation is now the home screen (`/`).
import { Redirect } from 'expo-router';

export default function ChatRouteRedirect() {
  return <Redirect href="/" />;
}
