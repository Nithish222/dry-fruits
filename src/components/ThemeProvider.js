"use client";

import { createContext, useContext, useEffect, useSyncExternalStore } from "react";

const ThemeContext = createContext();
const STORAGE_KEY = "theme";
const listeners = new Set();

// localStorage is the source of truth, read through useSyncExternalStore
// rather than copied into state by an effect - the server snapshot (light)
// is used during hydration, then React re-renders with the stored theme.
function subscribe(callback) {
  listeners.add(callback);
  window.addEventListener("storage", callback); // theme changed in another tab
  return () => {
    listeners.delete(callback);
    window.removeEventListener("storage", callback);
  };
}

function getSnapshot() {
  try {
    return localStorage.getItem(STORAGE_KEY) === "dark";
  } catch {
    return false;
  }
}

function getServerSnapshot() {
  return false;
}

export function ThemeProvider({ children }) {
  const darkMode = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", darkMode);
  }, [darkMode]);

  const toggleTheme = () => {
    try {
      localStorage.setItem(STORAGE_KEY, darkMode ? "light" : "dark");
    } catch {
      // Storage blocked - nothing to persist to.
    }
    listeners.forEach((listener) => listener());
  };

  return (
    <ThemeContext.Provider value={{ darkMode, toggleTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export const useTheme = () => useContext(ThemeContext);
