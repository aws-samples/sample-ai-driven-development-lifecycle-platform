import { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router';
import { useAuth } from '../context/AuthContext';
import { WebSocketProvider, useWebSocket } from '../context/WebSocketContext';
import { ChatPanel } from './chat/ChatPanel';
import { DocumentViewer } from './document/DocumentViewer';
import { FileBrowser } from './files/FileBrowser';
import { ProgressPanel } from './progress/ProgressPanel';
import { getFileContent, getFileObjectUrl, isImageFile, type FileTreeNode } from '../services/s3Service';
import {
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
} from './ui/resizeable';
import { ArrowLeft, LogOut, MessageSquare, FileText, FolderTree } from 'lucide-react';

interface Project {
  id: string;
  name: string;
  description: string;
  type: string;
  createdAt: string;
}

function useIsMobile(breakpoint = 768): boolean {
  const [isMobile, setIsMobile] = useState( // nosemgrep: react-props-in-state — initial value from prop, updates handled via effects
    typeof window !== 'undefined' ? window.innerWidth < breakpoint : false,
  );

  useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${breakpoint - 1}px)`);
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsMobile(mql.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, [breakpoint]);

  return isMobile;
}

function StatusDot({ status }: { status: 'disconnected' | 'connecting' | 'connected' | 'error' }) {
  const colors: Record<typeof status, string> = {
    connected: 'bg-green-500',
    connecting: 'bg-yellow-500',
    error: 'bg-red-500',
    disconnected: 'bg-gray-400',
  };
  const labels: Record<typeof status, string> = {
    connected: 'Connected',
    connecting: 'Connecting\u2026',
    error: 'Error',
    disconnected: 'Disconnected',
  };

  return (
    <span className="flex items-center gap-1.5 text-xs text-gray-500" aria-label={`Connection status: ${labels[status]}`}>
      <span className={`inline-block h-2 w-2 rounded-full ${colors[status]}`} />
      {labels[status]}
    </span>
  );
}

function TopNavBar({
  projectName,
  status,
  onBack,
  onSignOut,
}: {
  projectName: string;
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  onBack: () => void;
  onSignOut: () => void;
}) {
  return (
    <header className="flex items-center justify-between border-b border-gray-200 bg-white px-4 py-3 dark:border-gray-700 dark:bg-gray-900">
      <div className="flex items-center gap-3">
        <button
          onClick={onBack}
          aria-label="Back to projects"
          className="rounded-md p-1.5 text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-200"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <h1 className="text-sm font-semibold text-gray-900 dark:text-gray-100">
          {projectName}
        </h1>
        <StatusDot status={status} />
      </div>
      <button
        onClick={onSignOut}
        aria-label="Sign out"
        className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-gray-600 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-800 dark:hover:text-gray-100"
      >
        <LogOut className="h-3.5 w-3.5" />
        Sign Out
      </button>
    </header>
  );
}

function WorkspaceContent() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const { user, signOut } = useAuth();
  const {
    status,
    messages,
    currentStage,
    artifacts,
    messageCount,
    sendMessage,
    connect,
    disconnect,
    addArtifact,
    removeArtifact,
  } = useWebSocket();

  const isMobile = useIsMobile();
  const [activePanel, setActivePanel] = useState<'chat' | 'files' | 'document'>('chat');
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [projectName, setProjectName] = useState('Project');

  // Derive the S3 prefix slug from the project name (matches workspace_root set by main_ws.py)
  const projectSlug = projectName !== 'Project'
    ? projectName.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_\-]/g, '')
    : undefined;

  // Load project name from localStorage
  useEffect(() => {
    if (user && projectId) {
      try {
        const data = localStorage.getItem(`projects_${user.sub}`);
        if (data) {
          const projects: Project[] = JSON.parse(data);
          const found = projects.find((p) => p.id === projectId);
          if (found) setProjectName(found.name);
        }
      } catch {
        // ignore parse errors
      }
    }
  }, [user, projectId]);

  // Connect to WebSocket once project name is loaded
  useEffect(() => {
    if (projectId && projectName !== 'Project') {
      connect(projectId, 'Start workflow', projectName);
    }
    return () => {
      disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, projectName]);

  // Auto-select first artifact when artifacts change
  useEffect(() => {
    if (artifacts.length > 0 && !activeFilePath) {
      setActiveFilePath(artifacts[0].filePath);
    }
  }, [artifacts, activeFilePath]);

  const isComplete = messages.some((m) => m.type === 'workflow_complete');

  const handleBack = useCallback(() => {
    disconnect();
    navigate('/');
  }, [disconnect, navigate]);

  const handleSignOut = useCallback(async () => {
    disconnect();
    await signOut();
    navigate('/');
  }, [disconnect, signOut, navigate]);

  const handleSelectFile = useCallback((filePath: string) => {
    setActiveFilePath(filePath);
  }, []);

  const handleRetry = useCallback(
    (filePath: string) => {
      setActiveFilePath(filePath);
    },
    [],
  );

  const handleCloseFile = useCallback(
    (filePath: string) => {
      // If closing the active tab, switch to an adjacent one
      if (filePath === activeFilePath) {
        const idx = artifacts.findIndex((a) => a.filePath === filePath);
        const next = artifacts[idx + 1] ?? artifacts[idx - 1];
        setActiveFilePath(next?.filePath ?? null);
      }
      removeArtifact(filePath);
    },
    [activeFilePath, artifacts, removeArtifact],
  );

  // Handle file browser click: fetch content and add as artifact tab
  const handleFileBrowserSelect = useCallback(
    async (node: FileTreeNode) => {
      if (!node.key) return;

      // If already in artifacts, just select it
      const existing = artifacts.find((a) => a.filePath === node.key);
      if (existing) {
        setActiveFilePath(node.key);
        return;
      }

      // Add loading placeholder
      addArtifact(node.key, '');
      setActiveFilePath(node.key);

      try {
        if (isImageFile(node.key)) {
          const objectUrl = await getFileObjectUrl(node.key);
          addArtifact(node.key, '', objectUrl);
        } else {
          const content = await getFileContent(node.key);
          addArtifact(node.key, content);
        }
      } catch (err) {
        console.error('Failed to load file:', err);
      }
    },
    [artifacts, addArtifact],
  );

  if (isMobile) {
    return (
      <div className="flex h-screen flex-col bg-gray-50 dark:bg-gray-950">
        <TopNavBar
          projectName={projectName}
          status={status}
          onBack={handleBack}
          onSignOut={handleSignOut}
        />
        {/* Mobile toggle — 3 tabs */}
        <div className="flex border-b border-gray-200 dark:border-gray-700">
          <button
            onClick={() => setActivePanel('chat')}
            className={`flex flex-1 items-center justify-center gap-1.5 py-2 text-sm font-medium transition-colors ${
              activePanel === 'chat'
                ? 'border-b-2 border-blue-600 text-blue-600 dark:border-blue-400 dark:text-blue-400'
                : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200'
            }`}
          >
            <MessageSquare className="h-4 w-4" />
            Chat
          </button>
          <button
            onClick={() => setActivePanel('files')}
            className={`flex flex-1 items-center justify-center gap-1.5 py-2 text-sm font-medium transition-colors ${
              activePanel === 'files'
                ? 'border-b-2 border-blue-600 text-blue-600 dark:border-blue-400 dark:text-blue-400'
                : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200'
            }`}
          >
            <FolderTree className="h-4 w-4" />
            Files
          </button>
          <button
            onClick={() => setActivePanel('document')}
            className={`flex flex-1 items-center justify-center gap-1.5 py-2 text-sm font-medium transition-colors ${
              activePanel === 'document'
                ? 'border-b-2 border-blue-600 text-blue-600 dark:border-blue-400 dark:text-blue-400'
                : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200'
            }`}
          >
            <FileText className="h-4 w-4" />
            Documents
          </button>
        </div>
        <div className="flex-1 overflow-hidden">
          {activePanel === 'chat' && (
            <ChatPanel
              projectName={projectName}
              messages={messages}
              currentStage={currentStage}
              onSendMessage={sendMessage}
              isComplete={isComplete}
            />
          )}
          {activePanel === 'files' && (
            <div className="flex h-full flex-col">
              <div className="flex-1 overflow-hidden">
                <FileBrowser onFileSelect={handleFileBrowserSelect} projectPrefix={projectSlug} refreshTrigger={messageCount} />
              </div>
              <div className="h-1/3 border-t border-gray-200 dark:border-gray-700">
                <ProgressPanel refreshTrigger={messageCount} projectPrefix={projectSlug} />
              </div>
            </div>
          )}
          {activePanel === 'document' && (
            <DocumentViewer
              artifacts={artifacts}
              activeFilePath={activeFilePath}
              onSelectFile={handleSelectFile}
              onRetry={handleRetry}
              onCloseFile={handleCloseFile}
            />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col bg-gray-50 dark:bg-gray-950">
      <TopNavBar
        projectName={projectName}
        status={status}
        onBack={handleBack}
        onSignOut={handleSignOut}
      />
      <ResizablePanelGroup direction="horizontal" className="flex-1">
        {/* Left sidebar: File Browser + Progress Panel */}
        <ResizablePanel defaultSize={20} minSize={15} maxSize={35}>
          <ResizablePanelGroup direction="vertical">
            <ResizablePanel defaultSize={60} minSize={30}>
              <FileBrowser onFileSelect={handleFileBrowserSelect} projectPrefix={projectSlug} refreshTrigger={messageCount} />
            </ResizablePanel>
            <ResizableHandle withHandle />
            <ResizablePanel defaultSize={40} minSize={20}>
              <ProgressPanel refreshTrigger={messageCount} projectPrefix={projectSlug} />
            </ResizablePanel>
          </ResizablePanelGroup>
        </ResizablePanel>
        <ResizableHandle withHandle />

        {/* Center: Chat Panel */}
        <ResizablePanel defaultSize={40} minSize={25}>
          <ChatPanel
            projectName={projectName}
            messages={messages}
            currentStage={currentStage}
            onSendMessage={sendMessage}
            isComplete={isComplete}
          />
        </ResizablePanel>
        <ResizableHandle withHandle />

        {/* Right: Document Viewer */}
        <ResizablePanel defaultSize={40} minSize={25}>
          <DocumentViewer
            artifacts={artifacts}
            activeFilePath={activeFilePath}
            onSelectFile={handleSelectFile}
            onRetry={handleRetry}
            onCloseFile={handleCloseFile}
          />
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  );
}

export function ProjectWorkspace() {
  return (
    <WebSocketProvider>
      <WorkspaceContent />
    </WebSocketProvider>
  );
}
