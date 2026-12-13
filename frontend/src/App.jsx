import { Routes, Route, Link } from 'react-router-dom';
import NavBar from './components/NavBar.jsx';
import { useLanguage } from './context/LanguageContext.jsx';
import ProtectedRoute from './components/ProtectedRoute.jsx';
import GenesisAssistant from './components/GenesisAssistant.jsx';
import FeedbackWidget from './components/FeedbackWidget.jsx';

import Welcome from './pages/Welcome.jsx';
import Login from './pages/Login.jsx';
import Register from './pages/Register.jsx';
import TermsAndConditions from './pages/TermsAndConditions.jsx';
import PrivacyPolicy from './pages/PrivacyPolicy.jsx';
import TrustAndSafety from './pages/TrustAndSafety.jsx';
import DataDeletion from './pages/DataDeletion.jsx';
import ConfirmDeletion from './pages/ConfirmDeletion.jsx';
import ForgotPassword from './pages/ForgotPassword.jsx';
import ResetPassword from './pages/ResetPassword.jsx';
import Profile from './pages/Profile.jsx';
import FindJourney from './pages/FindJourney.jsx';
import OfferJourney from './pages/OfferJourney.jsx';
import BrowseJourneys from './pages/BrowseJourneys.jsx';
import MatchResults from './pages/MatchResults.jsx';
import JourneyDetails from './pages/JourneyDetails.jsx';
import Booking from './pages/Booking.jsx';
import FileDispute from './pages/FileDispute.jsx';
import MyDisputes from './pages/MyDisputes.jsx';
import MyJourneys from './pages/MyJourneys.jsx';
import BookingThread from './pages/BookingThread.jsx';
import SafetyCentre from './pages/SafetyCentre.jsx';
import DriverPro from './pages/DriverPro.jsx';
import DriverBalance from './pages/DriverBalance.jsx';
import DriverPayouts from './pages/DriverPayouts.jsx';
import Landing from './pages/Landing.jsx';
import Investors from './pages/Investors.jsx';
import ReferralRedirect from './pages/ReferralRedirect.jsx';
import Poster from './pages/Poster.jsx';
import NotFound from './pages/NotFound.jsx';

export default function App() {
  const { t } = useLanguage();
  return (
    <div className="app-shell">
      <NavBar />
      <main className="app-main">
        <Routes>
          <Route path="/" element={<Welcome />} />
          <Route path="/login" element={<Login />} />
          <Route path="/matatu" element={<Landing audience="matatu" />} />
          <Route path="/taxi" element={<Landing audience="taxi" />} />
          <Route path="/ride" element={<Landing audience="ride" />} />
          <Route path="/r/:code" element={<ReferralRedirect />} />
          <Route path="/poster" element={<Poster />} />
          <Route path="/register" element={<Register />} />
          <Route path="/terms" element={<TermsAndConditions />} />
          <Route path="/privacy" element={<PrivacyPolicy />} />
          <Route path="/trust" element={<TrustAndSafety />} />
          <Route path="/investors" element={<Investors />} />
          <Route path="/data-deletion" element={<DataDeletion />} />
          <Route path="/confirm-deletion" element={<ConfirmDeletion />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route
            path="/profile"
            element={
              <ProtectedRoute>
                <Profile />
              </ProtectedRoute>
            }
          />
          <Route path="/browse" element={<BrowseJourneys />} />
          <Route path="/find" element={<FindJourney />} />
          <Route path="/offer" element={<OfferJourney />} />
          <Route
            path="/matches/:journeyId"
            element={
              <ProtectedRoute>
                <MatchResults />
              </ProtectedRoute>
            }
          />
          <Route path="/journeys/:id" element={<JourneyDetails />} />
          <Route
            path="/bookings/:id"
            element={
              <ProtectedRoute>
                <Booking />
              </ProtectedRoute>
            }
          />
          <Route
            path="/bookings/:id/messages"
            element={
              <ProtectedRoute>
                <BookingThread />
              </ProtectedRoute>
            }
          />
          <Route
            path="/bookings/:id/dispute"
            element={
              <ProtectedRoute>
                <FileDispute />
              </ProtectedRoute>
            }
          />
          <Route
            path="/my-journeys"
            element={
              <ProtectedRoute>
                <MyJourneys />
              </ProtectedRoute>
            }
          />
          <Route
            path="/my-disputes"
            element={
              <ProtectedRoute>
                <MyDisputes />
              </ProtectedRoute>
            }
          />
          <Route path="/pro" element={<DriverPro />} />
          <Route
            path="/balance"
            element={
              <ProtectedRoute>
                <DriverBalance />
              </ProtectedRoute>
            }
          />
          <Route path="/wallet" element={<ProtectedRoute><DriverBalance /></ProtectedRoute>} />
          <Route
            path="/payouts"
            element={
              <ProtectedRoute>
                <DriverPayouts />
              </ProtectedRoute>
            }
          />
          <Route path="/safety" element={<SafetyCentre />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </main>
      <footer className="footer-note">
        {t('footer.tagline')} ·{' '}
        <Link to="/trust">{t('footer.trust')}</Link> · <Link to="/privacy">{t('footer.privacy')}</Link> ·{' '}
        <Link to="/data-deletion">{t('footer.deleteData')}</Link> ·{' '}
        <Link to="/investors">{t('footer.investors')}</Link> ·{' '}
        <a href="https://wa.me/447449494405?text=Hi%21%20I%20have%20feedback%20on%20RideShare%20Genesis." target="_blank" rel="noopener">
          {t('footer.feedback')}
        </a>
      </footer>
      <GenesisAssistant />
      <FeedbackWidget />
    </div>
  );
}
