import DatabaseMusicPlayer from '@/components/DatabaseMusicPlayer';

export default function LibraryPage() {
  // The same quiet layer over the wallpaper as /downloads: text on a bare picture has no contrast to count on.
  return (
    <div className="min-h-screen text-white bg-neutral-950/85 backdrop-blur-sm">
      <DatabaseMusicPlayer />
    </div>
  );
}

export const metadata = {
  title: 'Music Library - StableKraft',
  description: 'Browse and play music from your database-driven collection',
};