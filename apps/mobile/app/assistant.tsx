// Deep link alias: legacy quokka://assistant redirects cleanly to Conversation (/chat).
import { Redirect } from 'expo-router';

export default function AssistantRedirect() {
  return <Redirect href="/chat" />;
}
