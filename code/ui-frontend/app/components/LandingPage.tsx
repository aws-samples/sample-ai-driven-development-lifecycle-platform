/* nosemgrep: jsx-not-internationalized — workshop app, i18n not required */
import { useAuth } from '../context/AuthContext';
import { Button } from './ui/button';
import { Card, CardFooter, CardHeader, CardTitle, CardDescription } from './ui/card';
import { useNavigate } from 'react-router';
import { Plus, LogOut, Trash2, Loader2, FolderOpen, Settings } from 'lucide-react';
import { useState, useEffect, useCallback } from 'react';
import { CreateProjectDialog } from './CreateProjectDialog';
import { IntegrationConfigPanel } from './IntegrationConfigPanel';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui/alert-dialog';

export interface Project {
  id: string;
  name: string;
  description: string;
  type: string;
  createdAt: string;
}

export function LandingPage() {
  const { isAuthenticated, isLoading, user, signOut } = useAuth();
  const navigate = useNavigate();
  const [projects, setProjects] = useState<Project[]>([]);
  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false);
  const [deleteProjectId, setDeleteProjectId] = useState<string | null>(null);
  const [integrationPanelProject, setIntegrationPanelProject] = useState<Project | null>(null);

  useEffect(() => {
    if (isAuthenticated && user) {
      const projectsData = localStorage.getItem(`projects_${user.sub}`);
      if (projectsData) {
        setProjects(JSON.parse(projectsData));
      }
    }
  }, [isAuthenticated, user]);

  const handleCreateProject = useCallback((name: string, description: string, type: string) => {
    if (!user) return;

    const newProject: Project = {
      id: crypto.randomUUID(),
      name,
      description,
      type,
      createdAt: new Date().toISOString(),
    };

    const updatedProjects = [...projects, newProject];
    setProjects(updatedProjects);
    localStorage.setItem(`projects_${user.sub}`, JSON.stringify(updatedProjects));
    setIsCreateDialogOpen(false);
  }, [user, projects]);

  const handleDeleteProject = useCallback(async (projectId: string) => {
    if (!user) return;

    const updatedProjects = projects.filter((p) => p.id !== projectId);
    setProjects(updatedProjects);
    localStorage.setItem(`projects_${user.sub}`, JSON.stringify(updatedProjects));
    localStorage.removeItem(`messages_${projectId}`);
    localStorage.removeItem(`document_${projectId}`);
    setDeleteProjectId(null);
  }, [user, projects]);

  const handleSignOut = async () => {
    await signOut();
    setProjects([]);
  };

  // Loading state
  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-blue-50 to-indigo-100">
        <Loader2 className="size-8 animate-spin text-primary" />
      </div>
    );
  }

  // Unauthenticated welcome screen
  if (!isAuthenticated) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-gradient-to-br from-blue-50 to-indigo-100">
        <div className="text-center space-y-8">
          <div className="space-y-4">
            <h1 className="text-6xl font-bold text-gray-900">AI-DLC Platform</h1>
            <p className="text-xl text-gray-600 max-w-md mx-auto">
              Your AI-powered multi-agent system for the full software development lifecycle
            </p>
          </div>
          <Button
            size="lg"
            onClick={() => navigate('/sign-in')}
            className="px-8 py-6 text-lg"
          >
            Sign In
          </Button>
        </div>
      </div>
    );
  }

  // Authenticated view with project grid
  return (
    <div className="min-h-screen bg-gray-50">
      <header className="bg-white shadow-sm">
        <div className="max-w-7xl mx-auto px-4 py-4 flex justify-between items-center">
          <h1 className="text-2xl font-bold text-gray-900">My Projects</h1>
          <div className="flex items-center gap-4">
            <div className="text-right">
              <p className="text-sm font-medium text-gray-900">{user?.username}</p>
              {user?.role && (
                <p className="text-xs text-gray-500">{user.role}</p>
              )}
            </div>
            <Button variant="outline" size="sm" onClick={handleSignOut}>
              <LogOut className="size-4 mr-2" />
              Sign Out
            </Button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 py-8">
        <div className="flex justify-between items-center mb-6">
          <h2 className="text-xl font-semibold text-gray-900">Your Projects</h2>
          <Button onClick={() => setIsCreateDialogOpen(true)}>
            <Plus className="size-4 mr-2" />
            Create Project
          </Button>
        </div>

        {projects.length === 0 ? (
          <div className="text-center py-16">
            <FolderOpen className="size-16 mx-auto text-gray-300 mb-4" />
            <h3 className="text-lg font-medium text-gray-900 mb-2">No projects yet</h3>
            <p className="text-gray-500 mb-6">Create your first project to get started!</p>
            <Button onClick={() => setIsCreateDialogOpen(true)}>
              <Plus className="size-4 mr-2" />
              Create Your First Project
            </Button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {projects.map((project) => (
              <Card
                key={project.id}
                className="cursor-pointer hover:shadow-lg transition-shadow relative group"
                onClick={() => navigate(`/project/${project.id}`)}
              >
                <CardHeader>
                  <CardTitle className="text-lg">{project.name}</CardTitle>
                  <CardDescription className="line-clamp-2">{project.description}</CardDescription>
                </CardHeader>
                <CardFooter className="flex items-center justify-between">
                  <span className="text-xs text-gray-500 bg-gray-100 px-2 py-1 rounded">
                    {project.type}
                  </span>
                  <span className="text-xs text-gray-400">
                    {new Date(project.createdAt).toLocaleDateString()}
                  </span>
                </CardFooter>
                <Button
                  variant="ghost"
                  size="icon"
                  className="absolute top-2 right-10 opacity-0 group-hover:opacity-100 transition-opacity hover:bg-blue-50 hover:text-blue-600"
                  onClick={(e: React.MouseEvent) => {
                    e.stopPropagation();
                    setIntegrationPanelProject(project);
                  }}
                >
                  <Settings className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity hover:bg-red-50 hover:text-red-600"
                  onClick={(e: React.MouseEvent) => {
                    e.stopPropagation();
                    setDeleteProjectId(project.id);
                  }}
                >
                  <Trash2 className="size-4" />
                </Button>
              </Card>
            ))}
          </div>
        )}
      </main>

      <CreateProjectDialog
        open={isCreateDialogOpen}
        onOpenChange={setIsCreateDialogOpen}
        onCreateProject={handleCreateProject}
      />

      <AlertDialog open={deleteProjectId !== null} onOpenChange={() => setDeleteProjectId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Are you absolutely sure?</AlertDialogTitle>
            <AlertDialogDescription>
              This action cannot be undone. This will permanently delete the project and all related data.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => deleteProjectId && handleDeleteProject(deleteProjectId)}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {integrationPanelProject && (
        <IntegrationConfigPanel
          projectId={integrationPanelProject.id}
          projectName={integrationPanelProject.name}
          open={integrationPanelProject !== null}
          onClose={() => setIntegrationPanelProject(null)}
        />
      )}
    </div>
  );
}
