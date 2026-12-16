import { useEffect, useEffectEvent } from "react";
import {
  BrowserRouter,
  Routes,
  Route,
  Navigate,
  useLocation,
} from "react-router-dom";
import { useAuth } from "./context/useAuth";
import { useAuthPrompt } from "./context/useAuthPrompt";
import AuthRequiredModal from "./components/AuthRequiredModal";
import FeedbackPrompt from "./components/FeedbackPrompt";
import Login from "./pages/Login";
import Register from "./pages/Register";
import Watchlist from "./pages/Watchlist";
import Search from "./pages/Search";
import AiChat from "./pages/AiChat";
import DailyQuiz from "./pages/DailyQuiz";
import MovieDetails from "./pages/MovieDetails";
import ChangePassword from "./pages/ChangePassword";
import VerifyEmail from "./pages/VerifyEmail";
import ForgotPassword from "./pages/ForgotPassword";
import ResetPassword from "./pages/ResetPassword";
import PublicProfile from "./pages/PublicProfile";
import ActorDetails from "./pages/ActorDetails";
import Top100 from "./pages/Top100";
import Notifications from "./pages/Notifications";
import Settings from "./pages/Settings";
import Admin from "./pages/Admin";
import Discover from "./pages/Discover";
import ExtensionPrivacy from "./pages/ExtensionPrivacy";
import { ApiNotification } from "./components/ApiNotification";
import BottomNav from "./components/BottomNav";
import Sidebar, { SIDEBAR_PADDING_CLASS } from "./components/layout/Sidebar";
import type { JSX } from "react";

const ProtectedRoute = ({ children }: { children: JSX.Element }) => {
  const { isAuthenticated, isLoading } = useAuth();
  const { open } = useAuthPrompt();
  const promptSignIn = useEffectEvent(() => open());

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      promptSignIn();
    }
  }, [isLoading, isAuthenticated]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-[#c8963c]"></div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/search" replace />;
  }

  return children;
};

function AppRoutes() {
  const location = useLocation();

  return (
    <div key={location.pathname} className="animate-page-in">
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
        <Route path="/verify-email" element={<VerifyEmail />} />

        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/reset-password" element={<ResetPassword />} />

        <Route path="/user/:id" element={<PublicProfile />} />

        <Route path="/extension-privacy" element={<ExtensionPrivacy />} />

        <Route
          path="/top100/:type"
          element={
            <ProtectedRoute>
              <Top100 />
            </ProtectedRoute>
          }
        />

        <Route
          path="/change-password"
          element={
            <ProtectedRoute>
              <ChangePassword />
            </ProtectedRoute>
          }
        />

        <Route path="/search" element={<Search />} />

        <Route
          path="/watchlist"
          element={
            <ProtectedRoute>
              <Watchlist />
            </ProtectedRoute>
          }
        />

        <Route
          path="/discover"
          element={
            <ProtectedRoute>
              <Discover />
            </ProtectedRoute>
          }
        />

        <Route
          path="/ai-chat"
          element={
            <ProtectedRoute>
              <AiChat />
            </ProtectedRoute>
          }
        />

        <Route
          path="/quiz"
          element={
            <ProtectedRoute>
              <DailyQuiz />
            </ProtectedRoute>
          }
        />

        <Route path="/movie/:id" element={<MovieDetails />} />

        <Route
          path="/actor/:id"
          element={
            <ProtectedRoute>
              <ActorDetails />
            </ProtectedRoute>
          }
        />

        <Route
          path="/notifications"
          element={
            <ProtectedRoute>
              <Notifications />
            </ProtectedRoute>
          }
        />

        <Route
          path="/settings"
          element={
            <ProtectedRoute>
              <Settings />
            </ProtectedRoute>
          }
        />

        <Route
          path="/admin"
          element={
            <ProtectedRoute>
              <Admin />
            </ProtectedRoute>
          }
        />

        <Route path="/" element={<Navigate to="/search" replace />} />
        <Route path="*" element={<Navigate to="/search" replace />} />
      </Routes>
    </div>
  );
}

const CHROMELESS_PATHS = [
  "/login",
  "/register",
  "/verify-email",
  "/forgot-password",
  "/reset-password",
  "/extension-privacy",
];

function AppShell() {
  const location = useLocation();
  const hideChrome = CHROMELESS_PATHS.some((p) =>
    location.pathname.startsWith(p),
  );

  return (
    <div className="relative isolate min-h-[100dvh] bg-[#12100e] text-[#f0e6cc] font-sans overscroll-none selection:bg-[#c8963c] selection:text-[#12100e]">
      <div className="app-background" aria-hidden="true" />
      <ApiNotification />
      {!hideChrome && <Sidebar />}
      <div className={!hideChrome ? SIDEBAR_PADDING_CLASS : undefined}>
        <AppRoutes />
      </div>
      {!hideChrome && <BottomNav />}
      <AuthRequiredModal />
      {!hideChrome && <FeedbackPrompt />}
    </div>
  );
}

function App() {
  return (
    <BrowserRouter>
      <AppShell />
    </BrowserRouter>
  );
}

export default App;
