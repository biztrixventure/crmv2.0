import MarqueeBanner from './MarqueeBanner';
import AnnouncementPopup from './AnnouncementPopup';
import PollPopup from './PollPopup';

// Top-of-app engagement surfaces shown in every shell:
//   - scrolling marquee strip (below the nav)
//   - center-screen announcement popup (priority-styled, re-shows on cadence)
//   - the poll popup (a question to answer; result shown after the vote)
const EngagementBanners = () => (
  <>
    <MarqueeBanner />
    <AnnouncementPopup />
    <PollPopup />
  </>
);

export default EngagementBanners;
