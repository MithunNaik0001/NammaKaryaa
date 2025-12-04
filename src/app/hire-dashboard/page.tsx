"use client";

import React, { useEffect, useState } from "react";
import Link from 'next/link';
import { auth, db, storage, storageBucketName } from "../../lib/firebase";
import { doc, setDoc, serverTimestamp, collection, query, where, getDocs } from "firebase/firestore";
import { ref as sRef, uploadBytesResumable, getDownloadURL } from "firebase/storage";
import { MdWork, MdBookmark, MdDescription, MdPersonAdd, MdNotifications, MdSearch, MdAdd, MdMoreVert } from 'react-icons/md';
// Note: we no longer call `updateProfile` on the Auth user here; profile changes
// are persisted to Firestore only to avoid requiring auth updates from the client.

type Stats = {
    postedJobs: number | string;
    shortlisted: number | string;
    application: number | string;
    savedCandidates: number | string;
};


type Job = {
    id: string;
    title: string;
    meta?: string;
    logoChar?: string;
    logoClass?: string;
};

type HireProfession = {
    id: string;
    searchJob?: string;
    cityTown?: string;
    numJobs?: string;
    createdBy?: string;
};

export default function HireDashboardPage() {
    // Toggle to disable dashboard API calls (prevents 404s when backend not implemented)
    // There are two levels: an environment flag and an explicit in-UI enable switch.
    // This prevents accidental calls even if env var was set.
    const ENV_ENABLE = (process.env.NEXT_PUBLIC_ENABLE_DASHBOARD_API === 'true') || false;
    const [allowApi, setAllowApi] = useState<boolean>(false); // must be enabled in UI to allow calls
    const ENABLE_DASHBOARD_API = ENV_ENABLE && allowApi;
    // Profile editing state
    const [editingProfile, setEditingProfile] = useState(false);
    const [profileName, setProfileName] = useState<string>("Jony Rio");
    const [profileMenuLabel, setProfileMenuLabel] = useState<string>("Menu");
    const [photoFile, setPhotoFile] = useState<File | null>(null);
    const [photoPreview, setPhotoPreview] = useState<string | null>(null);
    const [savingProfile, setSavingProfile] = useState(false);
    const [profileError, setProfileError] = useState<string | null>(null);
    const [profileSuccess, setProfileSuccess] = useState<string | null>(null);
    const nameInputRef = React.useRef<HTMLInputElement | null>(null);

    // When entering edit mode, focus the name input so the user can type immediately.
    useEffect(() => {
        if (editingProfile) {
            setTimeout(() => {
                nameInputRef.current?.focus();
            }, 50);
        }
    }, [editingProfile]);

    useEffect(() => {
        // initialize from auth user if available
        const user = auth.currentUser;
        if (user) {
            if (user.displayName) setProfileName(user.displayName);
            if ((user as any).menuLabel) setProfileMenuLabel((user as any).menuLabel);
            if (user.photoURL) setPhotoPreview(user.photoURL);
        }
    }, []);

    function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
        const f = e.target.files && e.target.files[0];
        if (f) {
            setPhotoFile(f);
            setPhotoPreview(URL.createObjectURL(f));
        }
    }

    async function saveProfile() {
        setProfileError(null);
        setProfileSuccess(null);
        const user = auth.currentUser;
        if (!user) {
            setProfileError("You must be signed in to save profile changes.");
            return;
        }
        setSavingProfile(true);
        try {
            let photoURL: string | undefined = undefined;
            if (photoFile) {
                const path = `profilePhotos/${user.uid}/${Date.now()}_${photoFile.name}`;
                const ref = sRef(storage, path);
                try {
                    // Use a resumable upload so we can get progress and better error handling
                    const uploadTask = uploadBytesResumable(ref, photoFile);
                    await new Promise<void>((resolve, reject) => {
                        const unsubscribe = uploadTask.on(
                            'state_changed',
                            (snapshot) => {
                                // optional: report progress to console or UI
                                const pct = (snapshot.bytesTransferred / snapshot.totalBytes) * 100;
                                // console.debug(`Upload is ${pct}% done`);
                            },
                            (err) => {
                                unsubscribe();
                                console.error('Resumable upload error:', err);
                                reject(err);
                            },
                            async () => {
                                try {
                                    photoURL = await getDownloadURL(uploadTask.snapshot.ref);
                                    unsubscribe();
                                    resolve();
                                } catch (e) {
                                    unsubscribe();
                                    reject(e);
                                }
                            }
                        );
                    });
                } catch (uploadErr: any) {
                    console.error("Upload error:", uploadErr);
                    // Surface specific Storage error codes to help debugging
                    const code = uploadErr?.code || uploadErr?.name || 'unknown';
                    throw new Error(`Photo upload failed: ${uploadErr?.message || uploadErr} (code: ${code})`);
                }
            }

            // update Firestore user doc with richer details
            const userDocRef = doc(db, "users", user.uid);
            try {
                await setDoc(
                    userDocRef,
                    {
                        name: profileName,
                        menuLabel: profileMenuLabel,
                        photoURL: photoURL || null,
                        email: user.email || null,
                        lastSavedBy: user.uid,
                        storageBucket: storageBucketName || null,
                        updatedAt: serverTimestamp(),
                    },
                    { merge: true }
                );
            } catch (fsErr: any) {
                console.error("Firestore error:", fsErr);
                throw new Error("Saving user profile to Firestore failed: " + (fsErr?.message || fsErr));
            }

            setEditingProfile(false);
            setProfileSuccess("Profile saved successfully.");
        } catch (err: any) {
            console.error(err);
            setProfileError(err?.message ? String(err.message) : "Failed to save profile. Try again.");
        } finally {
            setSavingProfile(false);
        }
    }
    const [stats, setStats] = useState<Stats>({
        postedJobs: "-",
        shortlisted: "-",
        application: "-",
        savedCandidates: "-",
    });

    const [jobViews, setJobViews] = useState<number[]>([]);
    const [jobs, setJobs] = useState<Job[]>([]);
    const [hireProfessions, setHireProfessions] = useState<HireProfession[]>([]);

    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [hireError, setHireError] = useState<string | null>(null);
    const [manualFetch, setManualFetch] = useState(false);
    const [unreadCount, setUnreadCount] = useState(0);

    // Fetch hire-profession data from Firestore
    const fetchHireProfessions = async () => {
        const user = auth.currentUser;
        if (!user) {
            setHireError("Please sign in to view your posted jobs.");
            return;
        }

        try {
            setHireError(null);
            console.log("Fetching hire-professions for user:", user.uid);

            // Try fetching all documents first (temporary workaround for permissions)
            const collectionRef = collection(db, "proffessional");
            const snapshot = await getDocs(collectionRef);

            console.log("Total documents in proffessional:", snapshot.size);

            const data: HireProfession[] = [];
            snapshot.forEach((doc) => {
                const docData = doc.data() as HireProfession;
                console.log("Document:", doc.id, "createdBy:", docData.createdBy, "User:", user.uid);

                // Filter on client side to match current user
                if (docData.createdBy === user.uid) {
                    data.push({ ...docData, id: doc.id });
                }
            });

            console.log("Filtered documents for current user:", data.length);
            setHireProfessions(data);

            if (data.length === 0) {
                setHireError("No jobs posted yet. Create your first job posting!");
            }
        } catch (err: any) {
            console.error("Error fetching hire-professions:", err);
            setHireError(`Error: ${err.message || 'Failed to load jobs'}. Please check Firestore security rules.`);
        }
    };

    useEffect(() => {
        fetchHireProfessions();
    }, []);

    // Fetch unread notifications count
    useEffect(() => {
        const fetchUnreadCount = async () => {
            const user = auth.currentUser;
            if (!user) return;

            try {
                const q = query(
                    collection(db, "notifications"),
                    where("recipientId", "==", user.uid)
                );
                const snapshot = await getDocs(q);
                // Filter unread notifications in memory instead of in query
                const unreadDocs = snapshot.docs.filter(doc => doc.data().read === false);
                setUnreadCount(unreadDocs.length);
            } catch (err) {
                console.error("Error fetching notifications:", err);
            }
        };

        fetchUnreadCount();
        // Refresh every 30 seconds
        const interval = setInterval(fetchUnreadCount, 30000);
        return () => clearInterval(interval);
    }, []);

    // fetchAll is defined outside the effect so it can be called manually (Refresh button)
    const fetchAll = async () => {
        // If APIs are disabled, don't make any network requests (prevents 404s)
        if (!ENABLE_DASHBOARD_API) {
            setError('Dashboard API is disabled. Enable `NEXT_PUBLIC_ENABLE_DASHBOARD_API` to fetch data.');
            setLoading(false);
            return;
        }

        setLoading(true);
        setError(null);
        const controller = new AbortController();
        const signal = controller.signal;
        // safety timeout to avoid hanging loader
        const timeout = setTimeout(() => controller.abort(), 15000); // 15s
        try {
            // Fetch stats
            const statsRes = await fetch("/api/dashboard/stats", { signal });
            if (statsRes.ok) {
                const j = await statsRes.json();
                if (j) setStats(j);
            }

            // Fetch job views (for chart)
            const viewsRes = await fetch("/api/dashboard/jobviews", { signal });
            if (viewsRes.ok) {
                const v = await viewsRes.json();
                if (Array.isArray(v)) setJobViews(v);
            }

            // Fetch jobs list
            const jobsRes = await fetch("/api/dashboard/jobs", { signal });
            if (jobsRes.ok) {
                const js = await jobsRes.json();
                if (Array.isArray(js)) setJobs(js);
            }
        } catch (err: any) {
            console.error(err);
            if (err.name === 'AbortError') {
                setError('Request timed out. Please try again.');
            } else {
                setError('Failed to load dashboard data');
            }
        } finally {
            clearTimeout(timeout);
            setLoading(false);
        }
    };

    useEffect(() => {
        // no automatic fetch: data will load only when user clicks Refresh
    }, []);

    return (
        <div>
            <style>{`
                :root{--color-primary:#34d399;--color-secondary:#0f172a;--color-bg-light:#f8fafc;--color-card-bg:#ffffff;--color-text-subtle:#64748b;--color-gray-border:#e2e8f0;--color-stat-1:#dcfce7;--color-stat-2:#fffbeb;--color-stat-3:#fef2f2;--color-stat-4:#f0fdf4;--color-stat-icon-1:#84cc16;--color-stat-icon-2:#fbbf24;--color-stat-icon-3:#f43f5e;--color-stat-icon-4:#22c55e}
                *{box-sizing:border-box;margin:0;padding:0}
                html,body{height:100%;width:100%!important;overflow-x:hidden;margin:0!important;padding:0!important}
                body{font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background-color:var(--color-bg-light);color:var(--color-secondary);font-size:15px;line-height:1.6}
                .icon{display:inline-flex;justify-content:center;align-items:center;font-size:1.25rem;font-weight:bold;border-radius:50%;width:42px;height:42px}
                .icon-sm{width:30px;height:30px;font-size:.85rem}
                .dashboard-container{display:grid;grid-template-columns:250px 1fr;min-height:100vh;width:100vw!important;max-width:100%!important;overflow-x:hidden}
                .sidebar{background-color:var(--color-card-bg);padding:20px;border-right:1px solid var(--color-gray-border);display:flex;flex-direction:column;min-height:100vh;position:sticky;top:0;left:0;width:250px!important}
                .logo{font-size:1.5rem;font-weight:700;margin-bottom:30px;color:var(--color-secondary);display:flex;align-items:center}
                .logo-dot{width:10px;height:10px;background-color:var(--color-primary);border-radius:50%;margin-right:5px}
                .user-profile{display:flex;align-items:center;margin-bottom:30px}
                .user-profile img{width:45px;height:45px;border-radius:50%;margin-right:10px;object-fit:cover}
                .user-profile-info span{display:block;font-size:.9rem;color:var(--color-text-subtle)}
                .nav-link{display:flex;align-items:center;padding:12px 15px;margin:5px 0;border-radius:8px;color:var(--color-secondary);text-decoration:none;transition:all .2s ease;font-size:.95rem}
                .nav-link:hover{background-color:var(--color-bg-light);transform:translateX(2px)}
                .nav-link.active{background-color:var(--color-primary);color:white;font-weight:600}
                .nav-icon{margin-right:15px;font-size:1.15rem;color:var(--color-text-subtle);width:22px;text-align:center}
                .profile-complete{margin-top:auto;padding-top:20px;font-size:.85rem;color:var(--color-text-subtle)}
                .progress-bar-container{height:8px;background-color:var(--color-gray-border);border-radius:4px;margin-top:8px;overflow:hidden}
                .progress-bar{width:87%;height:100%;background:linear-gradient(90deg,var(--color-primary),#10b981);border-radius:4px;transition:width .3s ease}
                .logout{margin-top:20px;color:var(--color-text-subtle);text-decoration:none;display:flex;align-items:center;font-size:.9rem;transition:color .2s}
                .logout:hover{color:var(--color-secondary)}
                .main-content{padding:25px 35px;width:100%!important;max-width:100%!important;margin:0!important;min-height:100vh;background-color:var(--color-bg-light);flex:1}
                .top-header{display:flex;justify-content:space-between;align-items:center;padding-bottom:25px;margin-bottom:5px}
                .nav-links{display:flex;gap:5px}
                .nav-links a{text-decoration:none;color:var(--color-secondary);padding:8px 16px;font-weight:500;border-radius:6px;transition:all .2s;font-size:.95rem}
                .nav-links a:hover{color:var(--color-primary);background-color:rgba(52,211,153,.1)}
                .search-area{display:flex;align-items:center;gap:12px}
                .search-input{padding:10px 15px;border:1px solid var(--color-gray-border);border-radius:8px;width:250px;font-size:.95rem;transition:border-color .2s}
                .search-input:focus{outline:none;border-color:var(--color-primary)}
                .notification-bell{position:relative;cursor:pointer;background:none;border:none;font-size:1.5rem;padding:10px;border-radius:50%;transition:all .2s}
                .notification-bell:hover{background-color:var(--color-bg-light)}
                .notification-bell.big-bell{padding:12px;font-size:1.8rem;min-width:50px;min-height:50px;display:flex;align-items:center;justify-content:center}
                .notification-badge{position:absolute;top:8px;right:8px;background-color:#ef4444;color:white;font-size:0.7rem;font-weight:700;padding:3px 6px;border-radius:10px;min-width:18px;text-align:center;box-shadow:0 2px 4px rgba(239,68,68,.3)}
                .post-job-btn{background:linear-gradient(135deg,var(--color-primary),#10b981);color:white;padding:11px 24px;border:none;border-radius:8px;cursor:pointer;font-weight:600;display:flex;align-items:center;font-size:1rem;transition:all .2s;box-shadow:0 2px 8px rgba(52,211,153,.25)}
                .post-job-btn:hover{transform:translateY(-2px);box-shadow:0 4px 12px rgba(52,211,153,.35)}
                .dashboard-body h2{font-size:1.75rem;margin-bottom:24px;font-weight:700;color:var(--color-secondary);letter-spacing:-.02em}
                .stats-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:20px;margin-bottom:28px}
                .stat-card{background-color:var(--color-card-bg);padding:22px 20px;border-radius:12px;box-shadow:0 2px 8px rgba(0,0,0,.06);display:flex;flex-direction:column;justify-content:space-between;min-height:125px;transition:all .2s;border:1px solid transparent}
                .stat-card:hover{transform:translateY(-2px);box-shadow:0 4px 16px rgba(0,0,0,.1);border-color:var(--color-primary)}
                .stat-content{font-size:.95rem;color:var(--color-text-subtle);font-weight:500}
                .stat-number{font-size:2rem;font-weight:800;color:var(--color-secondary);margin-bottom:6px;line-height:1.2}
                .stat-icon{background-color:var(--color-stat-1);color:var(--color-stat-icon-1);float:right;width:42px;height:42px;font-size:1.2rem}
                .panels-grid{display:grid;grid-template-columns:1.8fr 1fr;gap:22px;margin-bottom:30px}
                .job-views-panel{background-color:var(--color-card-bg);padding:24px 22px;border-radius:12px;box-shadow:0 2px 8px rgba(0,0,0,.06);border:1px solid var(--color-gray-border)}
                .job-views-panel h3{font-size:1.15rem;font-weight:700;color:var(--color-secondary);margin-bottom:18px}
                .job-views-header{display:flex;justify-content:space-between;align-items:center;margin-bottom:18px}
                .job-views-header select{padding:8px 12px;border:1px solid var(--color-gray-border);border-radius:6px;font-size:.9rem;background-color:white;cursor:pointer;min-width:200px}
                .time-tabs{margin:18px 0 0 0;border-bottom:1px solid var(--color-gray-border);padding-bottom:0;display:flex;gap:4px;font-size:.9rem}
                .time-tabs button{background:none;border:none;padding:8px 16px;cursor:pointer;color:var(--color-text-subtle);font-weight:600;border-radius:6px 6px 0 0;transition:all .2s;position:relative}
                .time-tabs button:hover{color:var(--color-secondary);background-color:var(--color-bg-light)}
                .time-tabs button.active{color:var(--color-primary);background-color:rgba(52,211,153,.08)}
                .time-tabs button.active::after{content:'';position:absolute;bottom:0;left:0;right:0;height:2px;background-color:var(--color-primary)}
                .chart-area{height:240px;position:relative;background:linear-gradient(to top,var(--color-bg-light) 1px,transparent 1px);background-size:100% 48px;display:flex;align-items:flex-end;justify-content:space-around;padding-bottom:22px;padding-left:45px;margin-top:20px}
                .chart-y-axis{position:absolute;left:0;top:0;height:100%;width:45px;font-size:.8rem;color:var(--color-text-subtle);display:flex;flex-direction:column;justify-content:space-between;padding:12px 6px;text-align:right;font-weight:500}
                .chart-x-axis{display:flex;justify-content:space-between;width:100%;position:absolute;bottom:0;padding:0 5%;font-size:.85rem;color:var(--color-text-subtle);padding-left:45px;font-weight:500}
                .posted-job-panel{background-color:var(--color-card-bg);padding:24px 22px;border-radius:12px;box-shadow:0 2px 8px rgba(0,0,0,.06);border:1px solid var(--color-gray-border);max-height:500px;overflow-y:auto}
                .posted-job-panel h3{font-size:1.15rem;font-weight:700;color:var(--color-secondary);margin-bottom:18px;display:flex;align-items:center;gap:12px}
                .posted-job-panel h3 button{font-size:.85rem;padding:6px 12px;border-radius:6px;border:1px solid var(--color-gray-border);background:white;cursor:pointer;transition:all .2s;font-weight:500}
                .posted-job-panel h3 button:hover{background-color:var(--color-bg-light);border-color:var(--color-primary);color:var(--color-primary)}
                .job-item{display:flex;align-items:center;justify-content:space-between;padding:16px 0;border-bottom:1px solid var(--color-gray-border);transition:background-color .2s}
                .job-item:hover{background-color:rgba(52,211,153,.03);margin:0 -12px;padding:16px 12px;border-radius:8px}
                .job-item:last-child{border-bottom:none}
                .job-details{display:flex;align-items:center}
                .company-logo{width:44px;height:44px;border-radius:50%;background-color:var(--color-bg-light);margin-right:14px;display:flex;justify-content:center;align-items:center;font-weight:800;font-size:1.3rem;color:var(--color-text-subtle);flex-shrink:0}
                .company-logo-a{background-color:#f7f7f7;color:#000}
                .company-logo-p{background-color:#e0f2fe;color:#0ea5e9}
                .company-logo-o{background-color:#fff7ed;color:#f97316}
                .company-logo-a-red{background-color:#fee2e2;color:#ef4444}
                .company-logo-d{background-color:#f0fdf4;color:#22c55e}
                .job-title{font-weight:700;color:var(--color-secondary);font-size:1rem;margin-bottom:3px;line-height:1.3}
                .job-meta{font-size:.88rem;color:var(--color-text-subtle);line-height:1.4}
                .job-item button{background:none;border:none;cursor:pointer;color:var(--color-text-subtle);font-size:1.4rem;padding:6px;border-radius:6px;transition:all .2s}
                .job-item button:hover{background-color:var(--color-bg-light);color:var(--color-secondary)}
                @media (max-width: 1400px){
                    .stats-grid{grid-template-columns:repeat(2,1fr);gap:18px}
                    .panels-grid{grid-template-columns:1fr;gap:20px}
                }
            `}</style>

            <div>
                <main className="main-content">
                    <header className="top-header">
                        <nav className="nav-links">

                        </nav>
                        <div className="search-area">
                            <Link href="/actions">
                                <button style={{
                                    padding: '10px 20px',
                                    backgroundColor: 'var(--color-primary)',
                                    color: 'white',
                                    border: 'none',
                                    borderRadius: 8,
                                    cursor: 'pointer',
                                    fontWeight: 600,
                                    marginRight: 15,
                                    transition: 'background-color 0.2s'
                                }}>
                                    Home
                                </button>
                            </Link>
                            <Link href="/notifications">
                                <button className="notification-bell big-bell" title="Notifications">
                                    <MdNotifications style={{ fontSize: '2.2rem' }} />
                                    {unreadCount > 0 && (
                                        <span className="notification-badge">{unreadCount}</span>
                                    )}
                                </button>
                            </Link>
                            <Link href="/hire-proffesion">
                                <button className="post-job-btn"><MdAdd style={{ fontSize: '1.4rem', marginRight: 5 }} />Post a Job</button>
                            </Link>
                        </div>
                    </header>

                    <div className="dashboard-body">
                        <h2>Dashboard</h2>

                        <div className="stats-grid">
                            <div className="stat-card">
                                <div className="stat-content">
                                    <div className="stat-number">{hireProfessions.length}</div>
                                    Posted Job
                                </div>
                                <span className="icon stat-icon"><MdWork /></span>
                            </div>
                            <div className="stat-card">
                                <div className="stat-content">
                                    <div className="stat-number">0</div>
                                    Shortlisted
                                </div>
                                <span className="icon stat-icon" style={{ backgroundColor: "var(--color-stat-2)", color: "var(--color-stat-icon-2)" }}><MdBookmark /></span>
                            </div>
                            <div className="stat-card">
                                <div className="stat-content">
                                    <div className="stat-number">0</div>
                                    Applicants
                                </div>
                                <span className="icon stat-icon" style={{ backgroundColor: "var(--color-stat-4)", color: "var(--color-stat-icon-4)" }}><MdDescription /></span>
                            </div>
                            <div className="stat-card">
                                <div className="stat-content">
                                    <div className="stat-number">0</div>
                                    Save Candidate
                                </div>
                                <span className="icon stat-icon" style={{ backgroundColor: "var(--color-stat-4)", color: "var(--color-stat-icon-4)" }}><MdPersonAdd /></span>
                            </div>
                        </div>

                        <div className="panels-grid">
                            <div className="job-views-panel">
                                <h3 style={{ marginBottom: 10 }}>Job Views</h3>
                                <div className="job-views-header">
                                    <select>
                                        {hireProfessions.length > 0 ? (
                                            hireProfessions.map((hire) => (
                                                <option key={hire.id} value={hire.id}>
                                                    {hire.searchJob || 'Untitled Job'}
                                                </option>
                                            ))
                                        ) : (
                                            <option>No jobs posted yet...</option>
                                        )}
                                    </select>
                                </div>

                                <div className="time-tabs">
                                    <button>1h</button>
                                    <button className="active">Day</button>
                                    <button>Week</button>
                                    <button>Month</button>
                                    <button>Year</button>
                                </div>

                                <div className="chart-area">
                                    <div className="chart-y-axis">
                                        <div>300</div>
                                        <div>200</div>
                                        <div>100</div>
                                        <div>0</div>
                                    </div>

                                    {/* Simple visual representation of jobViews */}
                                    <div style={{ position: "absolute", left: "5%", right: "5%", bottom: 20, height: 150 }}>
                                        <div style={{ display: "flex", alignItems: "flex-end", height: "100%", gap: 6 }}>
                                            {jobViews.map((v, i) => (
                                                <div key={i} style={{ flex: 1, height: `${Math.max(6, Math.min(140, v))}px`, background: "rgba(52,211,153,0.45)", borderTopLeftRadius: 4, borderTopRightRadius: 4 }} />
                                            ))}
                                        </div>
                                    </div>

                                    <div className="chart-x-axis">
                                        <span>Sun</span>
                                        <span>Sat</span>
                                        <span>Mon</span>
                                        <span>Tue</span>
                                        <span>Wed</span>
                                        <span>Thu</span>
                                        <span>Fri</span>
                                        <span>Sat</span>
                                    </div>
                                </div>
                            </div>

                            <div className="posted-job-panel">
                                <h3 style={{ marginBottom: 20, display: 'flex', alignItems: 'center', gap: 12 }}>
                                    <span>Posted Job</span>
                                    <button
                                        onClick={fetchHireProfessions}
                                        style={{
                                            marginLeft: 'auto',
                                            padding: '6px 10px',
                                            borderRadius: 6,
                                            border: '1px solid var(--color-gray-border)',
                                            background: 'transparent',
                                            cursor: 'pointer'
                                        }}
                                    >
                                        Refresh
                                    </button>
                                </h3>

                                {hireError && (
                                    <div style={{ padding: '15px', marginBottom: '15px', background: '#fee2e2', color: '#991b1b', borderRadius: 8, fontSize: '0.9rem' }}>
                                        {hireError}
                                    </div>
                                )}

                                {hireProfessions.length === 0 && !hireError ? (
                                    <div style={{ padding: '20px 0', color: 'var(--color-text-subtle)', textAlign: 'center' }}>
                                        No jobs posted yet
                                    </div>
                                ) : (
                                    hireProfessions.map((hire) => (
                                        <div className="job-item" key={hire.id}>
                                            <div style={{ display: 'flex', alignItems: 'center' }}>
                                                <span className="company-logo company-logo-p">
                                                    {hire.searchJob && hire.searchJob[0] ? hire.searchJob[0].toUpperCase() : 'J'}
                                                </span>
                                                <div>
                                                    <div className="job-title">
                                                        {hire.searchJob || 'Job Position'}
                                                    </div>
                                                    <div className="job-meta">
                                                        {hire.cityTown || 'Location not specified'} • {hire.numJobs || '1'} {hire.numJobs === '1' ? 'Opening' : 'Openings'}
                                                    </div>
                                                </div>
                                            </div>
                                            <button style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-subtle)', fontSize: '1.5rem', padding: 5 }}>
                                                <MdMoreVert />
                                            </button>
                                        </div>
                                    ))
                                )}
                            </div>
                        </div>
                    </div>
                </main>
            </div>
        </div>
    );
}