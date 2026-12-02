import { Image } from 'expo-image';
import { useFocusEffect, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import BottomNav from '../../components/BottomNav';
import { buildListingHref } from '../../lib/listingNav';
import { useIsDesktopWeb } from '../../lib/responsive';
import { formatPrice } from '../../lib/money';
import { supabase } from '../../lib/supabase';
import { firstNameFrom, initialsFrom } from '../../lib/initials';
import { CATEGORIES, CATEGORY_OTHER } from '../../lib/categories';
import { BADGE_PROFILE_COLUMNS, listingBadge } from '../../lib/badges';
import { reportHandledError } from '../../lib/crashReporter';

const GOLD = '#B8860B';
const BLACK = '#1A1A18';
const DARK = '#2a2a2a';
const GREY = '#AAAAAA';

const PAGE_SIZE = 20;

// A bulk import from one seller used to fill the entire feed. Sindiso's
// WhatsApp catalogue was 24 of the marketplace's 31 listings, so a buyer
// opening the app saw one wholesaler's grocery list and nothing else —
// 23 of them with no photo, so 23 identical grey boxes.
//
// Consecutive listings from the same seller now collapse into ONE tile
// that opens their shopfront. The listings themselves are untouched:
// each keeps its own page, chat, Meet & Pay, price and search entry.
// This is purely how the feed draws them.
//
// THREE, NOT TWO. Someone posting a couch and a chair has not flooded
// anything, and collapsing that pair would hide a listing for no reason.
// A run has to be long enough to actually be a catalogue.
const GROUP_MIN = 3;

// Enough tiles to be sure the list is taller than any phone screen, so
// onEndReached has something to fire on. Deliberately generous: the
// cost of being wrong is one extra page fetch, and the cost of being
// wrong the other way is a feed that cannot be scrolled at all.
const MIN_TILES_TO_FILL_SCREEN = 8;

type FeedRow =
  | { kind: 'listing'; listing: any }
  | { kind: 'group'; userId: string; items: any[] };

// Runs are found in the order the feed already sorts by (created_at
// desc), NOT by gathering every listing a seller has. A seller who
// posted last week and again today should appear in both places — the
// point is to collapse a burst, not to bury someone's older items next
// to their newer ones.
function groupFeed(rows: any[]): FeedRow[] {
  const out: FeedRow[] = [];
  let i = 0;

  while (i < rows.length) {
    const uid = rows[i]?.user_id;

    // An absent user_id never groups — two listings from deleted
    // accounts are not "the same seller" just because both are null.
    //
    // Handled as its own branch rather than by letting the scan below
    // fail: the first version relied on `uid &&` short-circuiting the
    // while loop, which left the run EMPTY and silently dropped the
    // listing from the feed entirely. Three null-seller listings in,
    // zero tiles out. Found by testing, not by reading.
    if (!uid) {
      out.push({ kind: 'listing', listing: rows[i] });
      i += 1;
      continue;
    }

    let j = i;
    while (j < rows.length && rows[j]?.user_id === uid) j++;

    const run = rows.slice(i, j);
    if (run.length >= GROUP_MIN) {
      out.push({ kind: 'group', userId: uid, items: run });
    } else {
      for (const listing of run) out.push({ kind: 'listing', listing });
    }
    i = j;
  }

  return out;
}


// A SHORTCUT ROW, not the full taxonomy — it has always omitted
// 'Other', and 'More' is a link to /explore rather than a category.
//
// Seven plus More, because catItem is width:'22%' in a wrapping row:
// eight tiles fill two rows exactly, and a ninth starts a third row
// holding a single orphan.
//
// Taken from the head of the shared list, so reordering
// lib/categories.ts reorders this grid. Anything past the seventh is
// still reachable through More, still offered in full when posting,
// and still filterable in /explore.
const HOME_CATEGORY_COUNT = 7;
const categories = [
  ...CATEGORIES.filter((c) => c.label !== CATEGORY_OTHER).slice(0, HOME_CATEGORY_COUNT),
  { icon: '⋯', label: 'More' },
];


function getGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

export default function HomeScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  // FIX (desktop redesign): the listing grid was a fixed 2 columns
  // everywhere, which looks fine at phone width but leaves a wide
  // desktop frame (see _layout.tsx's DESKTOP_MAX_WIDTH) looking sparse
  // — two oversized cards with empty space around them rather than an
  // actual grid. FlatList requires remounting (via the key prop below)
  // whenever numColumns changes, since it precomputes row layout from
  // that number — this is the standard/documented way to change it at
  // runtime.
  const isDesktopWeb = useIsDesktopWeb();
  const numColumns = isDesktopWeb ? 4 : 2;

  const [listings, setListings] = useState<any[]>([]);
  const [sellerProfiles, setSellerProfiles] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [userName, setUserName] = useState('');
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [userEmail, setUserEmail] = useState('');
  const [deletionRequestedAt, setDeletionRequestedAt] = useState<string | null>(null);
  const [cancellingDeletion, setCancellingDeletion] = useState(false);
  const [showDashboardTab, setShowDashboardTab] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [featuredListing, setFeaturedListing] = useState<any>(null);
  // What this person is still looking for, and how many sellers have
  // priced it. null until known, so the strip below renders nothing at
  // all rather than flashing "0 offers" on every cold start.
  const [myWants, setMyWants] = useState<{ count: number; offers: number } | null>(null);

  useEffect(() => {
    loadUser();
    fetchListings(0, false);
    fetchFeaturedListing();
  }, []);

  // THE DOOR TO my-wanted-posts.tsx. Added 22 Oct 2026, because until
  // tonight there wasn't one that an anonymous asker could use.
  //
  // The only link to "What I'm looking for" in the entire app was on
  // profile.tsx — and profile.tsx turns anonymous sessions away to
  // /register before it renders anything. So someone who posted a want
  // without signing up had exactly one route to the prices sellers sent
  // back: the push notification, once. Swipe it away and the offer was
  // unreachable from inside the app, while sitting in the database with
  // their name on it.
  //
  // It was no better for the 29 real accounts, just less fatal: their
  // own wants were two taps deep behind an avatar, on a screen about
  // editing your phone number. A person who asks for something and
  // comes back the next day to see who answered should not have to
  // reason about where that lives.
  //
  // Reading the counts rather than just linking is the point. "What I'm
  // looking for ›" is a filing cabinet. "Garment steamer — 2 sellers
  // have replied" is the app doing the thing it promised, on the first
  // screen, and it is the only line on this page that is about THEM.
  //
  // Deliberately NOT inside loadUser(): that returns early on !user and
  // then reads my_profile(), neither of which an anonymous session gets
  // past usefully. This asks the one question that is actually valid for
  // them — what have I asked for, and did anyone answer.
  const fetchMyWants = useCallback(async () => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) { setMyWants(null); return; }

    // 'open' and 'matched' only. A closed, expired or fulfilled want is
    // history, and history belongs on the list screen, not on a strip
    // that is meant to say "this is live, go and look".
    const { data: requests, error } = await supabase
      .from('item_requests')
      .select('id')
      .eq('user_id', user.id)
      .in('status', ['open', 'matched']);

    if (error) {
      // Quiet. A missing strip is a smaller problem than an error
      // banner over a feed that loaded perfectly well — same judgement
      // loadUser() makes about my_profile() above.
      reportHandledError('home-my-wants', error);
      setMyWants(null);
      return;
    }

    if (!requests || requests.length === 0) { setMyWants(null); return; }

    const { count } = await supabase
      .from('item_responses')
      .select('id', { count: 'exact', head: true })
      .in('item_request_id', requests.map((r: any) => r.id));

    setMyWants({ count: requests.length, offers: count ?? 0 });
  }, []);

  // On focus, not just on mount: the count has to be right when someone
  // comes back from reading their offers, and this screen does not
  // remount on the way back. Same pattern as profile.tsx and
  // operator-requests.tsx.
  useFocusEffect(useCallback(() => { fetchMyWants(); }, [fetchMyWants]));

  async function cancelDeletion() {
    setCancellingDeletion(true);
    const { error: cancelError } = await supabase.rpc('cancel_account_deletion');
    setCancellingDeletion(false);

    if (cancelError) {
      console.log('cancel_account_deletion failed:', cancelError.message);
      reportHandledError('cancel-account-deletion', cancelError);
      return;
    }

    // Reload rather than just hiding the banner: the RPC also restores
    // the name from auth metadata, and the greeting and the avatar circle
    // are both reading the old 'Deleted user' value until this runs.
    await loadUser();
  }

  async function loadUser() {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;

    // Held so the circle has something to show when the profile call does
    // not come back. profile.tsx and dealer.tsx already fall back to the
    // email's first letter; this screen showed a bare '?', which reads as
    // "we do not know who you are" rather than "still loading".
    setUserEmail(user.email ?? '');

    // is_admin is no longer readable from the table — see my_profile().
    const { data: profile, error: profileError } = await supabase.rpc('my_profile').single();

    // FIX (6 Oct 2026). This error was DISCARDED. When my_profile()
    // failed — on web the likeliest cause is it firing before the session
    // has been restored, and the function raises 'Not authenticated' when
    // auth.uid() is null — profile came back null, setUserName was never
    // called, and the avatar sat on its fallback until the page was
    // reloaded. Nothing was logged, so there was no trace it had happened.
    //
    // Reported, not shown: a name in a circle is not worth an error
    // banner over a feed that loaded perfectly well.
    if (profileError) {
      console.log('my_profile failed on home:', profileError.message);
      reportHandledError('home-my-profile', profileError);
    }

    if (profile?.full_name) {
      // THE WHOLE name. This used to keep only the first word, because
      // the greeting wants a first name — and then handed that same
      // truncated string to the initials function, which correctly saw a
      // single word and returned two letters of it. "Thuthukani Lusaba"
      // became "Thuthukani" became TH, while every other screen showed
      // TL for the same person. The greeting takes its first name at
      // render instead; the circle needs the surname.
      setUserName(profile.full_name);
    }

    setAvatarUrl(profile?.avatar_url ?? null);
    setIsAdmin(!!profile?.is_admin);
    // Read through my_profile() rather than the table: authenticated has
    // SELECT on only 28 of the 46 columns and deletion_requested_at is
    // not one of them. The RPC is SECURITY DEFINER and returns the whole
    // row, so the flag arrives here without widening that grant.
    setDeletionRequestedAt((profile?.deletion_requested_at as string | null) ?? null);

    // CHANGED 6 Oct 2026. This was `hasPostedListing || isActiveOperator`,
    // which hid the Dashboard tab from anyone who had not yet posted — and
    // the Dashboard is the only route to Dealer Pro, the shop link and
    // analytics. So the people who most need persuading to sell were the
    // only ones who could not see any of the reasons to.
    //
    // dealer.tsx already moved the Dealer Pro card out of its own
    // isSeller block on 25 Sep for exactly this reason ("a paid tier
    // nobody can see is a paid tier nobody buys"). That made the card
    // visible to everyone who REACHES the screen; the screen stayed
    // gated. This is the other half of that fix.
    //
    // Safe because dealer.tsx still renders its seller-only sections
    // behind isSeller: a buyer opening it sees the Dealer Pro offer and
    // Add listing, not an empty analytics panel.
    //
    // The two queries this replaced — a listings count and a
    // delivery_operators lookup — ran on every load of this screen and
    // were used for nothing else. The operator one could never return
    // true anyway: delivery_operators holds zero rows and Book & Deliver
    // is paused, so this screen's "active operator" test had been dead
    // since it was written. Transport operators live in
    // profiles.operator_status.
    setShowDashboardTab(!user.is_anonymous);
  }

  // FIX (real bug, found during a thorough review): the featured
  // listing used to be derived by filtering whatever happened to be in
  // page 0 of the general chronological feed — meaning a genuinely
  // active featured listing (someone paid, or used the free promo,
  // specifically for prominent Home placement) would silently stop
  // appearing here the moment 20+ newer listings got posted, even
  // though featured_until was still in the future. That defeats the
  // entire point of the feature — "Featured" is supposed to mean
  // prominent regardless of recency, not "prominent only if also
  // coincidentally recent." Now a real, dedicated query, completely
  // independent of the general feed's pagination.
  async function fetchFeaturedListing() {
    const { data } = await supabase
      .from('listings')
      .select('*')
      .eq('status', 'active')
      .gt('featured_until', new Date().toISOString())
      .order('featured_until', { ascending: false })
      .limit(1)
      .maybeSingle();

    setFeaturedListing(data ?? null);
  }

  const fetchListings = async (page: number, append: boolean) => {
    if (append) setLoadingMore(true);

    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    const { data } = await supabase
      .from('listings')
      .select('*')
      .eq('status', 'active')
      .order('created_at', { ascending: false })
      .range(from, to);

    if (data) {
      setHasMore(data.length === PAGE_SIZE);
      setListings((prev) => (append ? [...prev, ...data] : data));

      if (data.length > 0) {
        const userIds = [...new Set(data.map((l: any) => l.user_id).filter(Boolean))];
        const { data: profiles } = await supabase
          .from('profiles')
          // BADGE_PROFILE_COLUMNS carries the Dealer Pro fields as well
          // as the Verified ones. Both are needed now that the chip is
          // computed from the seller's CURRENT state instead of read out
          // of listings.badge, which was written once at post time and
          // never updated. See lib/badges.ts.
          .select(`id, rating, rating_count, full_name, ${BADGE_PROFILE_COLUMNS}`)
          .in('id', userIds);

        if (profiles) {
          const profileMap: Record<string, any> = {};
          profiles.forEach((p: any) => { profileMap[p.id] = p; });
          setSellerProfiles((prev) => ({ ...prev, ...profileMap }));
        }
      }
    }

    setLoading(false);
    setLoadingMore(false);
  };

  const loadMore = useCallback(() => {
    if (loadingMore || !hasMore || loading) return;
    const nextPage = Math.floor(listings.length / PAGE_SIZE);
    fetchListings(nextPage, true);
  }, [loadingMore, hasMore, loading, listings.length]);

  function renderStarRating(rating: number, count: number) {
    if (!count || count === 0) return null;
    const fullStars = Math.round(rating);
    const stars = '★'.repeat(fullStars) + '☆'.repeat(5 - fullStars);
    return (
      <View style={styles.starRow}>
        <Text style={styles.starText}>{stars}</Text>
        <Text style={styles.starCount}>({count})</Text>
      </View>
    );
  }

  function ListHeader() {
    return (
      <View>
        <View style={styles.header}>
          <View>
            <View style={styles.logoRow}>
              {/* The real mark, not a letter in a circle. Same artwork
                  as the app icon and the website, so the three places
                  someone meets this brand now agree. */}
              <Image
                source={require('../../assets/images/logo-mark.png')}
                style={styles.logoIcon}
                contentFit="contain"
              />
              <Text style={styles.logoText}>
                Imbizo<Text style={styles.logoGold}>Hub</Text>
              </Text>
            </View>
            <Text style={styles.greeting}>
              {userName ? `${getGreeting()}, ${firstNameFrom(userName)}` : getGreeting()}
            </Text>
          </View>
          {/* Tappable, and shows the real photo once one is uploaded.
              profile.tsx already had the whole upload flow (camera and
              gallery, with orientation correction) — nothing here ever
              linked to it, and this header never read avatar_url at
              all, so a user who had set a photo still saw initials on
              the screen they look at most. */}
          <TouchableOpacity
            onPress={() => router.push('/profile')}
            activeOpacity={0.8}
            accessibilityLabel="Your profile"
          >
            {avatarUrl ? (
              <Image source={{ uri: avatarUrl }} style={styles.avatar} />
            ) : (
              <View style={styles.avatar}>
                <Text style={styles.avatarText}>
                  {initialsFrom(userName, userEmail ? userEmail[0].toUpperCase() : '?')}
                </Text>
              </View>
            )}
          </TouchableOpacity>
        </View>

        {/* ADDED 6 Oct 2026. Until today a pending deletion was invisible
            and irreversible: deletion_requested_at was written in one
            place, read nowhere, and cleared by nothing. Someone who
            changed their mind had no way back, and could carry on using
            the app for 29 days with no sign that it was about to be
            destroyed.

            Placed at the top of the feed, above everything, because it
            outranks every other thing this screen has to say. */}
        {deletionRequestedAt ? (
          <View style={styles.deletionBanner}>
            <Text style={styles.deletionTitle}>⚠️ This account is scheduled for deletion</Text>
            <Text style={styles.deletionBody}>
              Everything is removed on{' '}
              {new Date(new Date(deletionRequestedAt).getTime() + 30 * 24 * 60 * 60 * 1000)
                .toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}
              . You can stop it until then.
            </Text>
            <TouchableOpacity
              style={[styles.deletionBtn, cancellingDeletion && { opacity: 0.6 }]}
              onPress={cancelDeletion}
              disabled={cancellingDeletion}
              activeOpacity={0.85}
            >
              {cancellingDeletion
                ? <ActivityIndicator color="#1A1A18" />
                : <Text style={styles.deletionBtnText}>Keep my account</Text>}
            </TouchableOpacity>
            {/* Said plainly rather than discovered later. The deletion
                nulls these and they are stored nowhere else, so cancelling
                cannot bring them back. */}
            <Text style={styles.deletionNote}>
              Your name comes back. Your phone number, photo and town do not — you&apos;ll need to add
              those again.
            </Text>
          </View>
        ) : null}

        {/* REMOVED (product decision): this search bar was purely a
            shortcut to /explore — no live typing/filtering happened
            here, that all lives in explore.tsx itself. It duplicated
            the bottom nav's "Browse" tab, which goes to the exact same
            screen with the exact same real search box already on it.
            Removing it is cosmetic only; no search functionality was
            attached to this element. */}

        {/* Placed ABOVE "Post what you're looking for." on purpose.
            That banner invites you to ask; this one is the answer to an
            ask you already made. Telling someone to post a want while
            an unread price sits one screen away is the app talking over
            itself. */}
        {myWants ? (
          <TouchableOpacity
            style={[styles.myWantsStrip, myWants.offers > 0 && styles.myWantsStripLive]}
            onPress={() => router.push('/my-wanted-posts')}
            activeOpacity={0.85}
          >
            <View style={styles.vanBannerLeft}>
              <Text style={styles.vanBannerEmoji}>{myWants.offers > 0 ? '💬' : '🔎'}</Text>
              <View style={styles.vanBannerTextCol}>
                <Text style={styles.vanBannerTitle}>
                  {myWants.offers > 0
                    ? myWants.offers === 1
                      ? 'A seller has sent you a price'
                      : `${myWants.offers} sellers have sent you a price`
                    : `You're looking for ${myWants.count} thing${myWants.count !== 1 ? 's' : ''}`}
                </Text>
                <Text style={styles.vanBannerSub}>
                  {myWants.offers > 0
                    ? 'Tap to see what they offered'
                    : 'No replies yet — we\'ll let you know the moment one comes in'}
                </Text>
              </View>
            </View>
            <Text style={styles.vanBannerArrow}>›</Text>
          </TouchableOpacity>
        ) : null}

        <TouchableOpacity
          style={styles.wantedBanner}
          onPress={() => router.push('/post-wanted')}
          activeOpacity={0.85}
        >
          <View style={styles.vanBannerLeft}>
            <Text style={styles.vanBannerEmoji}>🔍</Text>
            <View style={styles.vanBannerTextCol}>
              {/* REWORDED 14 Nov 2026, from "Ask for it. Sellers come to
                  you." The old line was a slogan: it told you the
                  mechanism but never said what to DO. This one is an
                  instruction, and it pairs with the card below it —
                  "post what you're looking for" / "see what people want
                  to buy" are the two halves of the same market.

                  THIS NO LONGER MATCHES THE WEBSITE OR THE STORE. The
                  previous line was deliberately identical to the
                  website h1 and the store listing so that someone
                  installing from the store met the same sentence twice.
                  Changing it here broke that on purpose, not by
                  accident — if the slogan stays anywhere else, it is
                  because it was left, not because it was kept. */}
              <Text style={styles.vanBannerTitle}>Post what you’re looking for.</Text>
              <Text style={styles.vanBannerSub}>Post what you need — get prices back</Text>
            </View>
          </View>
          <Text style={styles.vanBannerArrow}>›</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.browseWantedBanner}
          onPress={() => router.push('/browse-wanted')}
          activeOpacity={0.85}
        >
          <View style={styles.vanBannerLeft}>
            <Text style={styles.vanBannerEmoji}>🛍️</Text>
            <View style={styles.vanBannerTextCol}>
              <Text style={styles.vanBannerTitle}>See what people want to buy</Text>
              <Text style={styles.vanBannerSub}>Browse open wants — respond with your price, free</Text>
            </View>
          </View>
          <Text style={styles.vanBannerArrow}>›</Text>
        </TouchableOpacity>

        {/* MOVED (product decision): this used to sit down in
            ListFooter, below "Recent listings" and right above the
            trust section — now grouped here instead, below "See what
            people want to buy", alongside the app's other secondary
            utility entry points rather than trailing at the very
            bottom of the whole feed. (It originally sat above the
            "Selling on WhatsApp?" card, which was removed 2 Dec 2026 —
            see the note further down.) */}
        <TouchableOpacity
          style={styles.vanBanner}
          onPress={() => router.push('/hirevan')}
          activeOpacity={0.85}
        >
          <View style={styles.vanBannerLeft}>
            <Text style={styles.vanBannerEmoji}>🚐</Text>
            <View style={styles.vanBannerTextCol}>
              <Text style={styles.vanBannerTitle}>Hire Transport</Text>
              <Text style={styles.vanBannerSub}>Post a trip — operators bid for your job</Text>
            </View>
          </View>
          <Text style={styles.vanBannerArrow}>›</Text>
        </TouchableOpacity>

        {/* ADDED 6 Nov 2026. The same screen and the same operators as
            "Hire Transport" above — only the door is different. Somebody
            with a parcel to send does not think "I will post a trip", so
            that card was invisible to them. ?for=delivery changes the
            heading and makes "Boxes or goods" the default answer to
            "What are you moving?"; nothing else differs, and /hirevan
            with no parameter behaves exactly as it always did.

            Deliberately NOT Book & Deliver, which is a different thing:
            that one is attached to a purchase, needs a seller, a listing
            and a price, and is reached from the chat where the deal was
            agreed. This is for anything at all, bought here or not. */}
        <TouchableOpacity
          style={styles.vanBanner}
          onPress={() => router.push('/hirevan?for=delivery')}
          activeOpacity={0.85}
        >
          <View style={styles.vanBannerLeft}>
            <Text style={styles.vanBannerEmoji}>📦</Text>
            <View style={styles.vanBannerTextCol}>
              <Text style={styles.vanBannerTitle}>Send something</Text>
              <Text style={styles.vanBannerSub}>Get anything delivered — operators send you a price</Text>
            </View>
          </View>
          <Text style={styles.vanBannerArrow}>›</Text>
        </TouchableOpacity>

        {/* REMOVED 2 Dec 2026 (product decision): the "Selling on
            WhatsApp? — Paste your whole catalog" card used to sit here,
            linking to /whatsapp-import. Taken off the home screen
            because it read as an invitation to abandon WhatsApp
            selling, which nobody in Bulawayo is going to do.

            ONLY THE CARD WAS REMOVED. /whatsapp-import still exists and
            still works (whatsapp-import.tsx, ~35KB), and
            styles.whatsappBanner below is deliberately left in place.
            Restoring this is one block, not a rebuild.

            Worth recording honestly: the card had almost no chance to
            fail on its own merits. In the weeks it was live the app was
            averaging close to zero sessions a day, so "it did not work"
            is not something the data can actually support. If seller
            signups ever become the bottleneck again, this is the
            cheapest thing to put back — it asks a seller to paste a
            list they have already written, not to change how they
            sell. */}

        {featuredListing && (
          <View style={styles.section}>
            <TouchableOpacity
              style={styles.featuredCard}
              onPress={() => router.push(`/listing?id=${featuredListing.id}`)}
              activeOpacity={0.85}
            >
              <View style={{ flex: 1 }}>
                <View style={styles.featuredBadge}>
                  <Text style={styles.featuredBadgeText}>FEATURED</Text>
                </View>
                <Text style={styles.featuredTitle} numberOfLines={1}>{featuredListing.title}</Text>
                <Text style={styles.featuredPrice}>${formatPrice(featuredListing.price)}</Text>
                <Text style={styles.featuredLoc}>{featuredListing.location}</Text>
              </View>
              {featuredListing.image_url ? (
                <Image source={{ uri: featuredListing.image_url }} style={styles.featuredImg} contentFit="cover" />
              ) : (
                <View style={styles.featuredImg}>
                  <Text style={styles.featuredEmoji}>📦</Text>
                </View>
              )}
            </TouchableOpacity>
          </View>
        )}

        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Browse categories</Text>
          <View style={styles.catGrid}>
            {categories.map((cat, i) => (
              <TouchableOpacity
                key={i}
                style={styles.catItem}
                onPress={() => router.push(
                  cat.label === 'More' ? '/explore' : `/explore?category=${encodeURIComponent(cat.label)}`
                )}
              >
                <Text style={styles.catIcon}>{cat.icon}</Text>
                <Text style={styles.catLabel} numberOfLines={1}>{cat.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <View style={[styles.section, { paddingBottom: 0 }]}>
          <View style={styles.sectionRow}>
            <Text style={styles.sectionTitle}>Recent listings</Text>
            <TouchableOpacity onPress={() => router.push('/explore')}>
              <Text style={styles.seeAll}>See all</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    );
  }

  function ListFooter() {
    return (
      <View>
        {loadingMore && (
          <ActivityIndicator color={GOLD} style={{ marginVertical: 16 }} />
        )}

        {/* MOVED (product decision): this used to sit up in ListHeader,
            right after the WhatsApp banner and before the featured
            listing/categories/recent listings — then briefly sat here in
            ListFooter, below a "Hire Transport" banner that has since
            moved back up into ListHeader too (see its own comment there).
            This trust section is now the only thing left in ListFooter,
            as the last thing before the bottom spacer. */}
        <View style={styles.trustSection}>
          <Text style={styles.trustTitle}>How ImbizoHub keeps you safe</Text>
          <View style={styles.trustRow}>
            <Text style={styles.trustIcon}>🔐</Text>
            <View style={{ flex: 1 }}>
              {/* CHANGED (wording, kept in sync with chat.tsx's
                  seller-facing "Confirm sale" pill/modal — same
                  terminology, same feature, just described here at a
                  glance for anyone browsing the home page before
                  they've ever opened a chat. Trimmed from "Confirm sale
                  and handover" alongside chat.tsx's header-pill overflow
                  fix, applied here too for consistency). Text-only. */}
              <Text style={styles.trustItemTitle}>Confirm sale</Text>
              <Text style={styles.trustItemSub}>Nothing's marked complete until both sides confirm, in person, with a one-time PIN</Text>
            </View>
          </View>
          <View style={styles.trustRow}>
            <Text style={styles.trustIcon}>🪪</Text>
            <View style={{ flex: 1 }}>
              <Text style={styles.trustItemTitle}>ID-verified delivery operators</Text>
              <Text style={styles.trustItemSub}>Drivers submit real identification before they can accept delivery jobs</Text>
            </View>
          </View>
          <View style={styles.trustRow}>
            <Text style={styles.trustIcon}>⭐</Text>
            <View style={{ flex: 1 }}>
              <Text style={styles.trustItemTitle}>Real ratings only</Text>
              <Text style={styles.trustItemSub}>Reviews only come from confirmed transactions — never fake, never bought</Text>
            </View>
          </View>
        </View>

        <View style={{ height: 80 + insets.bottom }} />
      </View>
    );
  }

  // Derived from the accumulated list rather than per page, so a run
  // that straddles a pagination boundary still collapses into one tile
  // instead of two.
  const feedRows = useMemo(() => groupFeed(listings), [listings]);

  // GROUPING CAN LEAVE TOO LITTLE TO SCROLL.
  //
  // A page is 20 listings, and Sindiso's import collapses all 20 into a
  // single tile — so the first page renders ONE card, the list is
  // shorter than the screen, and onEndReached never fires because there
  // is nothing to scroll. The feed would sit there showing one tile
  // with no way to reach the rest, which looks like an empty
  // marketplace rather than a busy one.
  //
  // So when grouping has left the screen thin and there is more to
  // fetch, fetch it. loadMore() already guards against overlapping
  // calls, and hasMore stops this once the end is reached.
  useEffect(() => {
    if (feedRows.length < MIN_TILES_TO_FILL_SCREEN) loadMore();
  }, [feedRows.length, loadMore]);

  return (
    <View style={styles.container}>
      <StatusBar style="light" />

      <FlatList
        key={numColumns}
        data={feedRows}
        keyExtractor={(row) =>
          row.kind === 'group' ? `g:${row.userId}:${row.items[0].id}` : `l:${row.listing.id}`
        }
        numColumns={numColumns}
        columnWrapperStyle={styles.listingRow}
        contentContainerStyle={styles.listingGridContainer}
        ListHeaderComponent={ListHeader}
        ListFooterComponent={ListFooter}
        onEndReached={loadMore}
        onEndReachedThreshold={0.5}
        ListEmptyComponent={
          loading ? (
            <ActivityIndicator color={GOLD} style={{ marginTop: 20 }} />
          ) : (
            <Text style={{ color: GREY, textAlign: 'center', marginTop: 20, paddingHorizontal: 16 }}>
              No listings yet.
            </Text>
          )
        }
        renderItem={({ item: row }) => {
          // A collapsed run of one seller's listings — see groupFeed().
          if (row.kind === 'group') {
            const g = sellerProfiles[row.userId];
            const prices = row.items
              .map((x: any) => Number(x.price))
              .filter((n: number) => Number.isFinite(n) && n > 0);
            const cheapest = prices.length ? Math.min(...prices) : null;
            return (
              <TouchableOpacity
                style={[styles.listingCard, styles.groupCard]}
                onPress={() => router.push(`/seller?id=${row.userId}`)}
              >
                {/* Four titles rather than four photos: a bulk import
                    usually has no photos at all (23 of Sindiso's 24
                    didn't), and four grey squares would say less than
                    the product names do. */}
                <View style={[styles.listingImg, styles.groupPreview]}>
                  {row.items.slice(0, 4).map((x: any) => (
                    <Text key={x.id} style={styles.groupPreviewLine} numberOfLines={1}>
                      {x.title}
                    </Text>
                  ))}
                  {row.items.length > 4 ? (
                    <Text style={styles.groupPreviewMore}>+{row.items.length - 4} more</Text>
                  ) : null}
                </View>
                <View style={styles.listingBody}>
                  <Text style={styles.listingTitle} numberOfLines={1}>
                    {g?.full_name || 'Seller'}
                  </Text>
                  <Text style={styles.listingPrice}>
                    {cheapest !== null ? `from $${formatPrice(cheapest)}` : 'See prices'}
                  </Text>
                  {g && g.rating_count > 0 && renderStarRating(g.rating, g.rating_count)}
                  <View style={styles.listingMeta}>
                    <Text style={styles.listingLoc}>{row.items[0].location}</Text>
                    <View style={styles.badgeGroup}>
                      <Text style={styles.badgeGroupText}>{row.items.length} items</Text>
                    </View>
                  </View>
                </View>
              </TouchableOpacity>
            );
          }

          const item = row.listing;
          const seller = sellerProfiles[item.user_id];
          return (
            <TouchableOpacity
              style={styles.listingCard}
              // NEW: swipe-through-postings context — see lib/listingNav.ts.
              // Built from the flat list, not the grouped rows, so
              // swiping still moves through every listing in order.
              onPress={() => router.push(buildListingHref(item.id, listings.map((x) => x.id)))}
            >
              {item.image_url ? (
                <Image
                  source={{ uri: item.image_url }}
                  style={styles.listingImg}
                  contentFit="cover"
                />
              ) : (
                // FIX (real bug, found via a live screenshot): this used
                // to always render <Image source={{uri: item.image_url}}/>
                // with no fallback — a listing with no photo (image_url
                // null) rendered as a bare, unlabeled dark box, which on
                // the website looked exactly like something had broken.
                // Same gap on every platform (confirmed: the listing has
                // no photo on the phone app either), not a web-only
                // issue, so fixed here for both. Mirrors the "No photos
                // yet" placeholder listing.tsx's detail-page carousel
                // already shows for the same situation.
                <View style={[styles.listingImg, styles.listingImgPlaceholder]}>
                  <Text style={styles.listingImgPlaceholderText}>📦</Text>
                </View>
              )}
              <View style={styles.listingBody}>
                <Text style={styles.listingTitle} numberOfLines={1}>{item.title}</Text>
                <Text style={styles.listingPrice}>${formatPrice(item.price)}</Text>
                {seller && seller.rating_count > 0 && renderStarRating(seller.rating, seller.rating_count)}
                <View style={styles.listingMeta}>
                  <Text style={styles.listingLoc}>{item.location}</Text>
                  {/* One chip, chosen by lib/badges.ts: Verified beats
                      Dealer beats New, and "New" now means posted in the
                      last NEW_LISTING_DAYS rather than "was new once".
                      Nothing here reads listings.badge any more. */}
                  {(() => {
                    const chip = listingBadge(sellerProfiles[item.user_id], item.created_at);
                    if (!chip) return null;
                    return chip === 'Verified' ? (
                      <View style={styles.badgeVerified}>
                        <Text style={styles.badgeVerifiedText}>Verified</Text>
                      </View>
                    ) : (
                      <View style={styles.badgeDealer}>
                        <Text style={styles.badgeDealerText}>{chip}</Text>
                      </View>
                    );
                  })()}
                </View>
              </View>
            </TouchableOpacity>
          );
        }}
      />

      <BottomNav active="home" showDashboardTab={showDashboardTab} isAdmin={isAdmin} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#111111' },
  header: { backgroundColor: BLACK, padding: 16, paddingTop: 50, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  logoRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  // No backgroundColor: the mark carries its own cream ground, so a
  // gold circle behind it only shows as fringing at the corners.
  logoIcon: { width: 26, height: 26, borderRadius: 6 },
  logoText: { fontSize: 18, fontWeight: '800', color: '#fff' },
  logoGold: { color: GOLD },
  greeting: { color: GREY, fontSize: 12, marginTop: 2 },
  avatar: { width: 36, height: 36, backgroundColor: GOLD, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: BLACK, fontSize: 13, fontWeight: '700' },
  // CHANGED: marginTop trimmed from 12 to 4 now that this banner sits
  // between browseWantedBanner and whatsappBanner (both marginTop: 4)
  // instead of trailing alone after "Recent listings" — 12 read as an
  // odd, larger gap than its new neighbors use between each other.
  // Red, not gold. Every other banner on this screen is an invitation;
  // this one is a warning, and it should not look like the others.
  deletionBanner: { backgroundColor: '#2e1a1a', borderRadius: 14, marginHorizontal: 16, marginTop: 12, marginBottom: 4, paddingHorizontal: 18, paddingVertical: 16, borderWidth: 1, borderColor: '#8a2a2a' },
  deletionTitle: { color: '#ffb3b3', fontSize: 14, fontWeight: '800', marginBottom: 6 },
  deletionBody: { color: '#e0c4c4', fontSize: 12.5, lineHeight: 18, marginBottom: 12 },
  deletionBtn: { backgroundColor: '#E8B44A', borderRadius: 12, paddingVertical: 13, alignItems: 'center' },
  deletionBtnText: { color: '#1A1A18', fontSize: 14, fontWeight: '800' },
  deletionNote: { color: '#b89a9a', fontSize: 11.5, lineHeight: 16, marginTop: 10 },
  vanBanner: { backgroundColor: '#1a1a2e', borderRadius: 14, marginHorizontal: 16, marginTop: 4, marginBottom: 4, paddingHorizontal: 18, paddingVertical: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 0.5, borderColor: '#3a3a5e' },
  wantedBanner: { backgroundColor: '#1a2e1a', borderRadius: 14, marginHorizontal: 16, marginTop: 12, marginBottom: 4, paddingHorizontal: 18, paddingVertical: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 0.5, borderColor: '#3a5e3a' },

  // Same shape as the three banners around it so it sits in the set
  // rather than looking bolted on, but neutral while nothing has
  // happened — this is a status line, not another thing to tap.
  myWantsStrip: { backgroundColor: '#1c1c1c', borderRadius: 14, marginHorizontal: 16, marginTop: 12, marginBottom: 4, paddingHorizontal: 18, paddingVertical: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 0.5, borderColor: '#333' },
  // Gold the moment a real price is waiting, and only then. If every
  // strip on this screen shouts, none of them do — the gold has to mean
  // one specific thing: someone answered you.
  myWantsStripLive: { backgroundColor: '#201a08', borderColor: GOLD, borderWidth: 1 },
  browseWantedBanner: { backgroundColor: '#2e2a1a', borderRadius: 14, marginHorizontal: 16, marginTop: 4, marginBottom: 4, paddingHorizontal: 18, paddingVertical: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 0.5, borderColor: '#5e5a3a' },
  whatsappBanner: { backgroundColor: '#1a2e22', borderRadius: 14, marginHorizontal: 16, marginTop: 4, marginBottom: 4, paddingHorizontal: 18, paddingVertical: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderWidth: 0.5, borderColor: '#25D366' },
  trustSection: { backgroundColor: '#161616', borderRadius: 14, marginHorizontal: 16, marginTop: 12, marginBottom: 4, padding: 18, borderWidth: 0.5, borderColor: '#2a2a2a' },
  trustTitle: { color: '#fff', fontSize: 14, fontWeight: '700', marginBottom: 14 },
  trustRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, marginBottom: 14 },
  trustIcon: { fontSize: 20, marginTop: 1 },
  trustItemTitle: { color: '#fff', fontSize: 13, fontWeight: '600', marginBottom: 2 },
  trustItemSub: { color: '#999', fontSize: 11, lineHeight: 16 },
  vanBannerLeft: { flexDirection: 'row', alignItems: 'center', gap: 14, flex: 1, minWidth: 0 },
  vanBannerTextCol: { flex: 1, minWidth: 0 },
  vanBannerEmoji: { fontSize: 28 },
  vanBannerTitle: { color: '#ffffff', fontSize: 15, fontWeight: '700' },
  vanBannerSub: { color: '#8888aa', fontSize: 12, marginTop: 2 },
  vanBannerArrow: { color: GOLD, fontSize: 24, fontWeight: '300' },
  section: { backgroundColor: BLACK, paddingHorizontal: 16, paddingBottom: 14, marginTop: 10 },
  sectionTitle: { color: '#fff', fontSize: 13, fontWeight: '700', marginBottom: 10 },
  sectionRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  seeAll: { color: GOLD, fontSize: 11 },
  featuredCard: { backgroundColor: DARK, borderRadius: 14, padding: 16, borderWidth: 0.5, borderColor: GOLD, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  featuredBadge: { backgroundColor: GOLD, borderRadius: 20, paddingHorizontal: 8, paddingVertical: 2, marginBottom: 6, alignSelf: 'flex-start' },
  featuredBadgeText: { color: BLACK, fontSize: 10, fontWeight: '700' },
  featuredTitle: { color: '#fff', fontSize: 14, fontWeight: '700', marginBottom: 2 },
  featuredPrice: { color: GOLD, fontSize: 16, fontWeight: '800' },
  featuredLoc: { color: GREY, fontSize: 11, marginTop: 3 },
  featuredImg: { width: 80, height: 80, backgroundColor: '#333', borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  featuredEmoji: { fontSize: 32 },
  catGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  // FIX (real user report: "Appliances should fit in one line"): the
  // tile's 10pt horizontal padding ate enough of its 22% width that
  // "Appliances" — the longest label in the set — overflowed by about
  // one character and wrapped to "Appliance" / "s", making that one
  // tile taller than its row neighbours. Padding is now vertical-only
  // (the grid's own 8pt gap already separates the tiles, so the inner
  // horizontal padding was doing nothing but stealing text width), and
  // catLabel gets numberOfLines={1} at the call site as a hard
  // guarantee against wrap on narrower devices. The 22% width and the
  // 4-across geometry are deliberately unchanged — this only reclaims
  // space inside each tile.
  catItem: { backgroundColor: DARK, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 2, width: '22%', alignItems: 'center', borderWidth: 0.5, borderColor: '#333' },
  catItemActive: { borderColor: GOLD },
  catIcon: { fontSize: 20, marginBottom: 4 },
  catLabel: { color: '#ccc', fontSize: 10 },
  catLabelActive: { color: GOLD },
  // FIX (same bug class already caught in my-wanted-posts.tsx /
  // browse-wanted.tsx): the vertical `gap: 8` on this FlatList's
  // contentContainerStyle (row-to-row spacing) is the same unreliable
  // pattern already fixed elsewhere — replaced with marginBottom on
  // the card itself. listingRow's `gap: 8` is untouched: that's a
  // normal flexDirection row View (columnWrapperStyle, not the
  // contentContainer), where gap has always been reliable.
  listingGridContainer: { paddingHorizontal: 16 },
  listingRow: { gap: 8 },
  listingCard: { backgroundColor: '#222', borderRadius: 12, overflow: 'hidden', borderWidth: 0.5, borderColor: '#333', flex: 1, marginBottom: 8 },
  // CHANGED (real bug, reported via screenshot: a portrait bike photo
  // had its top/bottom sliced off): this used to be a fixed height
  // (120px, with a separate 170px override for wider desktop cards) —
  // effectively a ~3:2 landscape crop box, which aggressively trims
  // portrait or square photos (the norm for phone-shot listings).
  // aspectRatio locks the crop to a square instead, scaling
  // automatically with the card's actual width (2 columns on mobile, 4
  // on desktop — see numColumns above) so a single style now works for
  // both, and the crop only trims a sliver off the edges instead of a
  // third of the photo. Matches the square-thumbnail norm eBay and
  // Facebook Marketplace both use for grid browsing.
  listingImg: { aspectRatio: 1, width: '100%' },
  listingImgPlaceholder: { backgroundColor: DARK, alignItems: 'center', justifyContent: 'center' },
  listingImgPlaceholderText: { fontSize: 28, opacity: 0.5 },
  groupCard: { borderColor: '#4a4132' },
  groupPreview: { backgroundColor: DARK, padding: 10, justifyContent: 'center', gap: 4 },
  groupPreviewLine: { color: '#cfcfcf', fontSize: 10, lineHeight: 14 },
  groupPreviewMore: { color: GOLD, fontSize: 10, fontWeight: '800', marginTop: 2 },
  badgeGroup: { backgroundColor: '#3a3020', borderRadius: 4, paddingHorizontal: 5, paddingVertical: 2 },
  badgeGroupText: { color: GOLD, fontSize: 9, fontWeight: '800' },
  listingBody: { padding: 8 },
  listingTitle: { color: '#fff', fontSize: 12, fontWeight: '700', marginBottom: 2 },
  listingPrice: { color: GOLD, fontSize: 13, fontWeight: '800', marginBottom: 3 },
  starRow: { flexDirection: 'row', alignItems: 'center', gap: 3, marginBottom: 3 },
  starText: { fontSize: 10, color: GOLD },
  starCount: { fontSize: 9, color: GREY },
  listingMeta: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  listingLoc: { color: GREY, fontSize: 10 },
  badgeVerified: { backgroundColor: '#1a3a1a', borderRadius: 4, paddingHorizontal: 5, paddingVertical: 2 },
  badgeVerifiedText: { color: '#4A90D9', fontSize: 9 },
  badgeDealer: { backgroundColor: '#3a2800', borderRadius: 4, paddingHorizontal: 5, paddingVertical: 2 },
  badgeDealerText: { color: GOLD, fontSize: 9 },
});
