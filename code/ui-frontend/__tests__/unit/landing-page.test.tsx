import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { LandingPage, type Project } from '../../app/components/landingPage';

// Radix uses scrollIntoView which jsdom doesn't implement
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
});

// Mock useNavigate
const mockNavigate = vi.fn();
vi.mock('react-router', () => ({
  useNavigate: () => mockNavigate,
}));

// Mock useAuth - default: unauthenticated
const mockSignOut = vi.fn().mockResolvedValue(undefined);
let mockAuthState = {
  isAuthenticated: false,
  isLoading: false,
  user: null as any,
  signOut: mockSignOut,
};

vi.mock('../../app/context/AuthContext', async () => {
  const actual = await vi.importActual('../../app/context/AuthContext');
  return {
    ...actual,
    useAuth: () => mockAuthState,
  };
});

const testUser = {
  sub: 'user-sub-abc',
  username: 'testuser',
  email: 'test@example.com',
  groups: ['software-developer'],
  role: 'Software Developer',
};

const testProjects: Project[] = [
  {
    id: 'proj-1',
    name: 'Project Alpha',
    description: 'First project',
    type: 'development',
    createdAt: '2024-01-15T10:00:00.000Z',
  },
  {
    id: 'proj-2',
    name: 'Project Beta',
    description: 'Second project',
    type: 'research',
    createdAt: '2024-02-20T12:00:00.000Z',
  },
];

describe('LandingPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', {
      store: {} as Record<string, string>,
      getItem(key: string) { return this.store[key] ?? null; },
      setItem(key: string, value: string) { this.store[key] = value; },
      removeItem(key: string) { delete this.store[key]; },
      clear() { this.store = {}; },
    });
    mockAuthState = {
      isAuthenticated: false,
      isLoading: false,
      user: null,
      signOut: mockSignOut,
    };
  });

  describe('Loading state', () => {
    it('shows a loading spinner while auth is loading', () => {
      mockAuthState = { ...mockAuthState, isLoading: true };
      render(<LandingPage />);

      // The Loader2 icon renders as an SVG with animate-spin class
      const spinner = document.querySelector('.animate-spin');
      expect(spinner).toBeInTheDocument();
    });
  });

  describe('Unauthenticated view', () => {
    it('shows welcome screen with app name and description', () => {
      render(<LandingPage />);

      expect(screen.getByText('AI-DLC Platform')).toBeInTheDocument();
      expect(screen.getByText(/AI-powered multi-agent system/)).toBeInTheDocument();
    });

    it('shows a Sign In button', () => {
      render(<LandingPage />);

      expect(screen.getByRole('button', { name: 'Sign In' })).toBeInTheDocument();
    });

    it('navigates to /sign-in when Sign In button is clicked', () => {
      render(<LandingPage />);

      fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));

      expect(mockNavigate).toHaveBeenCalledWith('/sign-in');
    });
  });

  describe('Authenticated view - header', () => {
    beforeEach(() => {
      mockAuthState = {
        isAuthenticated: true,
        isLoading: false,
        user: testUser,
        signOut: mockSignOut,
      };
    });

    it('displays the user username', () => {
      render(<LandingPage />);

      expect(screen.getByText('testuser')).toBeInTheDocument();
    });

    it('displays the user role', () => {
      render(<LandingPage />);

      expect(screen.getByText('Software Developer')).toBeInTheDocument();
    });

    it('shows a Sign Out button', () => {
      render(<LandingPage />);

      expect(screen.getByRole('button', { name: /Sign Out/ })).toBeInTheDocument();
    });

    it('calls signOut when Sign Out button is clicked', async () => {
      render(<LandingPage />);

      fireEvent.click(screen.getByRole('button', { name: /Sign Out/ }));

      await waitFor(() => {
        expect(mockSignOut).toHaveBeenCalled();
      });
    });
  });

  describe('Authenticated view - empty state', () => {
    beforeEach(() => {
      mockAuthState = {
        isAuthenticated: true,
        isLoading: false,
        user: testUser,
        signOut: mockSignOut,
      };
    });

    it('shows empty state CTA when no projects exist', () => {
      render(<LandingPage />);

      expect(screen.getByText('No projects yet')).toBeInTheDocument();
      expect(screen.getByText('Create your first project to get started!')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Create Your First Project/ })).toBeInTheDocument();
    });
  });

  describe('Authenticated view - project grid', () => {
    beforeEach(() => {
      mockAuthState = {
        isAuthenticated: true,
        isLoading: false,
        user: testUser,
        signOut: mockSignOut,
      };
      localStorage.setItem(`projects_${testUser.sub}`, JSON.stringify(testProjects));
    });

    it('loads and displays projects from localStorage', () => {
      render(<LandingPage />);

      expect(screen.getByText('Project Alpha')).toBeInTheDocument();
      expect(screen.getByText('Project Beta')).toBeInTheDocument();
    });

    it('navigates to /project/:projectId when a project card is clicked', () => {
      render(<LandingPage />);

      fireEvent.click(screen.getByText('Project Alpha'));

      expect(mockNavigate).toHaveBeenCalledWith('/project/proj-1');
    });

    it('shows Create Project button in the header area', () => {
      render(<LandingPage />);

      expect(screen.getByRole('button', { name: /Create Project/ })).toBeInTheDocument();
    });
  });

  describe('Project creation', () => {
    beforeEach(() => {
      mockAuthState = {
        isAuthenticated: true,
        isLoading: false,
        user: testUser,
        signOut: mockSignOut,
      };
    });

    it('opens CreateProjectDialog when Create Project is clicked', async () => {
      render(<LandingPage />);

      fireEvent.click(screen.getByRole('button', { name: /Create Your First Project/ }));

      await waitFor(() => {
        expect(screen.getByText('Create New Project')).toBeInTheDocument();
      });
    });
  });
});
