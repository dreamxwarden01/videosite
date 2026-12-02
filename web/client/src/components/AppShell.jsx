import { useState, useEffect, useRef, useMemo } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Header from './Header';
import Sidebar from './Sidebar';
import PlaybackDisabledBanner from './PlaybackDisabledBanner';
import { useAuth } from '../context/AuthContext';
import { apiGet } from '../api';
import { slideDirection } from '../utils/navSlide';
import { createCourseListRefresh, shouldRefreshCourseList } from '../services/courseList';

// Whole-site shell (account-portal style): a top bar (brand + avatar menu) over
// a body of [drill-in sidebar | content]. The sidebar's Courses pane is fed the
// enrolled-course list, refetched on first load, return home or exit from admin so
// a course deactivated/deleted in admin drops out of the sidebar. The list (and
// its refetcher) are shared with the content via outlet context. Which sidebar
// pane shows is derived from the route (/admin/*).
export default function AppShell() {
  const location = useLocation();
  const { user } = useAuth();
  const [courses, setCourses] = useState(null); // null = loading

  const courseListRefresh = useMemo(() => createCourseListRefresh({
    request: () => apiGet('/api/courses'),
    update: setCourses,
  }), []);
  const refreshCourses = courseListRefresh.refresh;
  const listPathRef = useRef(null);
  useEffect(() => {
    courseListRefresh.start();
    return () => {
      courseListRefresh.stop();
      // StrictMode's effect replay must issue a new initial request after the
      // cleanup invalidates the first one, including on a direct course URL.
      listPathRef.current = null;
    };
  }, [courseListRefresh]);

  // The admin rail's back arrow restores the previous course URL, not always
  // '/'. Refresh on that boundary too, leaving the visible list/scroll intact.
  useEffect(() => {
    const previousPath = listPathRef.current;
    listPathRef.current = location.pathname;
    if (shouldRefreshCourseList(previousPath, location.pathname)) refreshCourses();
  }, [location.pathname, refreshCourses]);

  // Course list <-> watch slide. Computed during render, because at this point
  // the ref still holds the PREVIOUS committed path — which is what lets the
  // animation class be on the incoming page's very first paint. Setting it from
  // an effect would paint one frame at rest and then jump.
  const prevPathRef = useRef(null);
  const slide = slideDirection(prevPathRef.current, location.pathname);
  useEffect(() => { prevPathRef.current = location.pathname; }, [location.pathname]);

  const inAdmin = location.pathname.startsWith('/admin');

  // Remember the last course-area location (path + query, so the list page is
  // preserved) so the sidebar's back button restores exactly where the user was
  // before they went into Admin. STATE, not a ref: the button is LABELLED from
  // this now, and a ref mutated in an effect gives React no reason to re-render
  // (and reading it during render is impure). React bails out when the value is
  // unchanged, so moving around the course area costs no extra renders. Resets
  // to '/' on a full page load — which is exactly the "entered admin without a
  // course" case, and the button then reads "Home".
  const [lastCoursePath, setLastCoursePath] = useState('/');
  useEffect(() => {
    if (!inAdmin) setLastCoursePath(location.pathname + location.search);
  }, [inAdmin, location.pathname, location.search]);

  const isPlaybackPage = location.pathname === '/'
    || location.pathname.startsWith('/course/')
    || location.pathname.startsWith('/watch/');
  const missingPlay = !!user && !user.permissions?.allowPlayback;
  // Material access is irrelevant on the video-playback page (no materials there),
  // so its message only applies on the course pages — never on /watch/*.
  const missingMat = !!user && !user.permissions?.accessAttachments && !location.pathname.includes('/watch/');
  const showBanner = (missingPlay || missingMat) && isPlaybackPage;

  // The new student pages (welcome + course view + watch) get an
  // account-portal-style max-width; the admin pages keep the full content
  // width for their tables. Theater mode lifts the cap via CSS on the watch page.
  // The admin Courses pages (list + drilled-in course) mirror the student
  // course view, so they get the same cap — but ONLY /admin/courses*, not the
  // other (intentionally full-width) /admin pages.
  const capped = location.pathname === '/'
    || location.pathname.startsWith('/course/')
    || location.pathname.startsWith('/watch/')
    || location.pathname.startsWith('/admin/courses')
    || location.pathname.startsWith('/admin/users')
    || location.pathname.startsWith('/admin/enrollment');
  const body = (
    <>
      {showBanner && <PlaybackDisabledBanner playback={missingPlay} materials={missingMat} />}
      <Outlet context={{ courses, refreshCourses }} />
    </>
  );

  return (
    <>
      <Header onBrand={refreshCourses} />
      <div className="vs-body">
        <Sidebar courses={courses} inAdmin={inAdmin} backTo={lastCoursePath} />
        <main className="vs-content">
          {/* .vs-page spans the whole content pane, unlike the 920px-capped
              .vs-content-inner — translateX(100%) has to clear the pane, and on
              a wide screen the capped box is narrower than that. */}
          <div className={slide ? "vs-page " + slide : "vs-page"}>
            {capped ? <div className="vs-content-inner">{body}</div> : body}
          </div>
        </main>
      </div>
    </>
  );
}
