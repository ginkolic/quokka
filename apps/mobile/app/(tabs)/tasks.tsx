// Deep-link and route compatibility alias: /tasks lands on the Tasks page of the 2-page home shell.
import { Redirect } from 'expo-router';

export default function TasksRouteRedirect() {
  return <Redirect href={{ pathname: '/', params: { page: 'tasks' } }} />;
}
