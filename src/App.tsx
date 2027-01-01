import { EditorShell } from './components/EditorShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles/index.css';

export default function App() {
  return (
    <ErrorBoundary scope="root">
      <EditorShell />
    </ErrorBoundary>
  );
}
