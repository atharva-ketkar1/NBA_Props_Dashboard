import React, { useState } from 'react';
import { Sidebar } from './Sidebar';
import { TopNav } from './TopNav';

interface LayoutProps {
  children: React.ReactNode;
  sidebarProps?: any;
  topNavProps?: Omit<React.ComponentProps<typeof TopNav>, 'onMenuClick'>;
  // Independent "still working" signal, shown regardless of whether any
  // skeleton beneath it happens to read correctly as loading content.
  isLoading?: boolean;
}

export const Layout: React.FC<LayoutProps> = ({ children, sidebarProps, topNavProps, isLoading = false }) => {
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);

  return (
    <div className="flex flex-col h-screen bg-bgMainFixed text-white font-sans overflow-hidden">

      {/* Top Navigation */}
      <TopNav onMenuClick={() => setIsSidebarOpen(true)} {...topNavProps} />
      {isLoading && <div className="top-loading-bar" />}

      {/* Main Container - adds gap between TopNav and content, and creates the grid layout */}
      <div className="flex flex-1 min-h-0 overflow-y-auto overflow-x-hidden custom-scrollbar relative p-4 lg:p-4 2xl:p-6 gap-4 2xl:gap-6 pb-0 items-start">

        {/* Sidebar */}
        {/* The Sidebar component handles its own responsive positioning (fixed on mobile, static on desktop) */}
        <Sidebar isOpen={isSidebarOpen} onClose={() => setIsSidebarOpen(false)} {...sidebarProps} />

        {/* Mobile Backdrop */}
        {isSidebarOpen && (
          <div
            className="fixed inset-0 bg-black/50 backdrop-blur-sm z-[55] lg:hidden"
            onClick={() => setIsSidebarOpen(false)}
          ></div>
        )}

        {/* Main Content */}
        <main className="flex-1 min-h-0 relative w-full min-w-0 rounded-xl">
          <div className="w-full max-w-[1600px] 2xl:max-w-[1920px] mx-auto pb-6">
            {children}
          </div>
        </main>
      </div>
    </div>
  );
};
