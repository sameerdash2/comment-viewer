const config = require('../config.json');
const { convertComment, printTimestamp } = require('./utils');
const logger = require('./logger');
const fs = require('fs');

const MAX_CONSECUTIVE_ERRORS = 3;

class Video {
    constructor(app, io, socket) {
        this._app = app;
        this._io = io;
        this._socket = socket;

        this.debugStream = fs.createWriteStream('debug.txt', { flags: 'a' });

        this.reset();
    }

    reset() {
        this._indexedComments = 0; // All retrieved comments + their reply counts
        this._newComments = 0;
        this._newCommentThreads = 0;
        this._loadComplete = false;

        this._reportedLowResults = 0;
    }

    handleNewVideo(item) {
        this.reset();
        if (item !== -1) {
            this._video = item;
            this._id = this._video.id;
            this._commentCount = Number(this._video.statistics.commentCount);
            // this._logToDatabase = this._commentCount >= 500;
            this._logToDatabase = true; // Currently needed as comments are only sent from database
            this.fetchTestComment();
        }
    }

    fetchTitle(idString, consecutiveErrors = 0) {
        return this._app.ytapi.executeVideo(idString).then((response) => {
            if (response.data.pageInfo.totalResults > 0) {
                this.handleNewVideo(response.data.items[0]);
                // After receiving video info, frontend will wait for the commentsInfo event (except for live streams)
                this._socket.emit("videoInfo", { videoObject: this._video });
            }
            else {
                this._socket.emit("idInvalid");
            }
        }, (err) => {
            const error = err.response.data.error.errors[0];
            logger.log('error', "Video execute error on %s: %d ('%s') - '%s'",
                idString, err.code, error.reason, error.message);

            if (++consecutiveErrors < MAX_CONSECUTIVE_ERRORS) {
                if (error.reason === "quotaExceeded") {
                    this._app.ytapi.quotaExceeded();
                    this._socket.emit("quotaExceeded");
                }
                else if (error.reason === "processingFailure") {
                    setTimeout(() => this.fetchTitle(idString, consecutiveErrors), 100);
                }
            }
            else {
                logger.log('warn', "Giving up video fetch on '%s' due to %d consecutive errors.", idString, consecutiveErrors);
            }
        });
    }

    fetchTestComment(consecutiveErrors = 0) {
        this._app.ytapi.executeTestComment(this._video.id).then(() => {
            this._commentsEnabled = true;
            // for upcoming/live streams, disregard a 0 count.
            if (!(this._video.snippet.liveBroadcastContent !== "none" && this._commentCount === 0)) {
                // Make graph available if 1 hour has passed, to ensure at least 2 points on the graph
                this._graphAvailable = this._commentCount >= 10
                    && new Date(this._video.snippet.publishedAt).getTime() <= (Date.now() - 60 * 60 * 1000);

                const videoInDb = typeof this._app.database.checkVideo(this._id).row !== "undefined";

                // Check if video's comment count exceeds the set maximum.
                // If so, make sure the video isn't already retrieved (from when it had fewer comments).
                this._commentCountTooLarge = this._commentCount > config.maxLoad && !videoInDb;

                // Check if the daily "warning" threshold has been passed.
                // If so, check if the comment count is too large with the strict threshold,
                // and that the video isn't already retrieved.
                const commentThreadsToday = this._app.database.commentThreadsFetchedToday();
                this._blockedToday = commentThreadsToday >= config.dailyThreshold
                    && this._commentCount >= config.limitAfterThreshold
                    && !videoInDb;
                if (this._blockedToday) {
                    logger.log('info', "Blocking video %s with %s comments, since %s comment threads fetched today.",
                        this._id, this._commentCount.toLocaleString(), commentThreadsToday.toLocaleString());
                }

                // Pass data to frontend
                this._socket.emit("commentsInfo", {
                    num: this._commentCount,
                    disabled: false,
                    max: (this._commentCountTooLarge) ? config.maxLoad : -1,
                    largeAfterThreshold: this._blockedToday ? config.limitAfterThreshold : -1,
                    graph: this._graphAvailable,
                    error: false
                });
            }
        }, (err) => {
            const error = err.response.data.error.errors[0];
            if (error.reason !== "commentsDisabled") {
                logger.log('error', "TEST comment execute error on %s: %d ('%s') - '%s'",
                    this._id, err.code, error.reason, error.message);
            }

            const errorPayload = {
                num: this._commentCount,
                disabled: false,
                max: -1,
                largeAfterThreshold: -1,
                graph: false,
                error: true
            };

            if (++consecutiveErrors < 3) {
                if (error.reason === "quotaExceeded") {
                    this._app.ytapi.quotaExceeded();
                    this._socket.emit("quotaExceeded");
                }
                else if (error.reason === "processingFailure") {
                    setTimeout(() => this.fetchTestComment(consecutiveErrors), 100);
                }
                else if (this._video.snippet.liveBroadcastContent === "none" && error.reason === "commentsDisabled") {
                    this._commentsEnabled = false;
                    this._socket.emit("commentsInfo", {
                        num: this._commentCount,
                        disabled: true,
                        max: -1,
                        largeAfterThreshold: -1,
                        graph: false,
                        error: false
                    });
                }
                else {
                    // Unknown error. Or members-only content
                    this._socket.emit("commentsInfo", errorPayload);
                }
            } else {
                logger.log('warn', "Giving up TEST comment fetch on %s due to %d consecutive errors.", this._id, consecutiveErrors);
                this._socket.emit("commentsInfo", errorPayload);
            }
        });
    }

    shouldReFetch = (row) => {
        const now = Date.now();
        const initialCommentCount = Number(row.initialCommentCount);
        const videoAge = now - new Date(this._video.snippet.publishedAt).getTime();
        const currentCommentsAge = now - row.retrievedAt;
        const MONTH = 30 * 24 * 60 * 60 * 1000;

        // Determine whether the comment set should be re-fetched by seeing if it meets at least 1 condition.
        // These will probably change over time
        const doReFetch = (
            // Comment count has doubled
            initialCommentCount * 2 < this._commentCount
            // 6 months have passed since initial fetch
            || currentCommentsAge > 6 * MONTH
        );

        if (doReFetch && this._commentCount > 5000) {
            const commentsAgeHours = currentCommentsAge / 1000 / 60 / 60;
            const videoAgeHours = videoAge / 1000 / 60 / 60;
            logger.log('info', "Re-fetching video %s. initialCommentCount %s; current commentCount %s; current comments age %sh; video age %sh.",
                this._id, (initialCommentCount).toLocaleString(), (this._commentCount).toLocaleString(),
                commentsAgeHours.toLocaleString(), videoAgeHours.toLocaleString());
        }
        return doReFetch;
    }

    handleLoad(type) {
        if (
            this._commentsEnabled
            && !this._commentCountTooLarge
            && !this._blockedToday
            && type === "dateOldest"
        ) {
            this._newComments = 0;
            this._newCommentThreads = 0;
            const now = Date.now();
            this._startTime = now;

            if (this._logToDatabase) {
                const { row, actuallyInProgress, inDeletion } = this._app.database.checkVideo(this._id);
                if (row) {
                    // Comments exist in the database.

                    if (inDeletion) {
                        this._socket.emit("loadStatus", -2);
                    }
                    else if (row.inProgress) {
                        this._socket.join('video-' + this._id);
                        if (!actuallyInProgress) {
                            // Comment set is stuck in an unfinished state.
                            // Use nextPageToken to continue fetch if possible
                            if (row.nextPageToken) {
                                logger.log('info', "Attempting to resume unfinished fetch process on %s. Indexed %s comments; total expected: %s",
                                    this._id, row.commentCount.toLocaleString(), this._commentCount.toLocaleString());
                                this._indexedComments = row.commentCount ?? 0;

                                this._app.database.reAddVideo(this._id);
                                this.fetchAllComments(row.nextPageToken, false);
                            }
                            else {
                                logger.log('info', "Could not resume unfinished fetch process on %s. Restarting.", this._id);
                                this.reFetchVideo(row);
                            }
                        }
                    }
                    // 5-minute cooldown before doing any new fetch
                    else if ((now - row.lastUpdated) <= 5*60*1000) {
                        this._loadComplete = true; // To permit statistics retrieval later
                        this.requestLoadedComments("dateOldest", 0, config.defaultPageSize, false, undefined, undefined, true);
                    }
                    // Re-fetch all comments from scratch if needed
                    else if (this.shouldReFetch(row)) {
                        this.reFetchVideo(row);
                    }
                    // Append to existing set of comments
                    else {
                        logger.log('info', "Appending to video %s. %s total; %s new.",
                            this._id, (this._commentCount).toLocaleString(), (this._commentCount - row.commentCount).toLocaleString());
                        this._indexedComments = row.commentCount ?? 0;
                        this._app.database.reAddVideo(this._id);
                        const lastCommentRow = this._app.database.getLastComment(this._id);
                        this._lastComment = { id: lastCommentRow.id, publishedAt: lastCommentRow["MAX(publishedAt)"] };
                        this.startFetchProcess(true);
                    }
                }
                else {
                    // New video
                    this._app.database.addVideo(this._id, this._commentCount);
                    this.startFetchProcess(false);
                }
            }
            else {
                this.startFetchProcess(false);
            }
        }
    }

    reFetchVideo = (row) => {
        // If video has over 100,000 comments, delete in chunks
        if (row.commentCount > 100000) {
            this._app.database.deleteVideoChunks(this._id, true);
            this._socket.emit("loadStatus", -2);
        } else {
            this._app.database.deleteVideo(this._id);
            this._app.database.addVideo(this._id, this._commentCount);
            this.startFetchProcess(false);
        }
    }

    startFetchProcess = (appendToDatabase) => {
        // Join a room so load status can be broadcast to multiple users
        this._socket.join('video-' + this._id);

        this.fetchAllComments("", appendToDatabase);
    }

    fetchAllComments(pageToken, appending, consecutiveErrors = 0) {
        // Impose 30-second limit on API response.
        let timeoutHolder = new Promise((resolve) => setTimeout(resolve, 30*1000, -1));
        Promise.race([timeoutHolder, this._app.ytapi.executeCommentChunk(this._id, pageToken)]).then((response) => {
            if (response === -1) {
                logger.log('warn', "Fetch process on %s timed out. Indexed %s comments; total expected: %s",
                    this._id, this._indexedComments.toLocaleString(), this._commentCount.toLocaleString());
                this._app.database.abortVideo(this._id);
                return;
            }

            // 2023-10-29 API issues: Log youtube API returning low number of results.
            if (this._reportedLowResults < 2 && response.data.nextPageToken && response.data.items.length < 100) {
                logger.log('warn', "API returned only %d comments for video %s. commentCount: %s",
                    response.data.items.length, this._id, this._commentCount.toLocaleString());
                this._reportedLowResults++;
            }

            let proceed = true;
            const convertedComments = [];
            // Pinned comments always appear first regardless of their date (thanks google)
            // (this also means the pinned comment can be identified as long as it isn't the newest comment; could possibly use that in future)
            if (response.data.items.length > 1 && response.data.items[0].snippet.topLevelComment.snippet.publishedAt
                    < response.data.items[1].snippet.topLevelComment.snippet.publishedAt) {
                // If the pinned comment precedes the last date, shift it out of the array in order not to
                // distort the date-checking later. Keep it in convertedComments to update its database entry
                // since its likeCount is probably increasing rapidly.
                if (appending && new Date(response.data.items[0].snippet.topLevelComment.snippet.publishedAt).getTime() < this._lastComment.publishedAt) {
                    convertedComments.push(convertComment(response.data.items.shift()));
                }

            }
            let newIndexed;
            for (const commentThread of response.data.items) {
                // If appending to database-stored comments, check if the records have been reached by
                // comparing IDs of the last stored comment.
                // In case it's been deleted, also check if the current date has surpassed the last comment's date.
                // Equal timestamps can slip through, but they should be taken care of by database.
                const currentDate = new Date(commentThread.snippet.topLevelComment.snippet.publishedAt).getTime();
                if (appending && (commentThread.id === this._lastComment.id || currentDate < this._lastComment.publishedAt)) {
                    proceed = false;
                    break;
                }

                convertedComments.push(convertComment(commentThread));
                newIndexed = 1 + commentThread.snippet.totalReplyCount;
                this._indexedComments += newIndexed;
                this._newComments += newIndexed;
                this._newCommentThreads++;
            }

            if (convertedComments.length > 0 && this._logToDatabase) {
                // Write new comments to database
                this._app.database.writeNewComments(this._id, convertedComments,
                    this._indexedComments, response.data.nextPageToken || null);
            }

            // Broadcast load status to clients to display percentage
            this._io.to('video-' + this._id).emit("loadStatus", this._indexedComments);

            // Sometimes, the API returns an empty page of comments and gives no nextPageToken.
            // Retry this request 3 times. If nothing changes, assume it's really the end of comments.
            if (
                response.data.items.length === 0
                && response.data.nextPageToken === undefined
                && this._indexedComments < this._commentCount
                && ++consecutiveErrors < MAX_CONSECUTIVE_ERRORS
            ) {
                logger.log('warn', "Empty API response received on %s after %s of %s expected comments indexed. Retrying.",
                    this._id, this._indexedComments.toLocaleString(), this._commentCount.toLocaleString());
                setTimeout(() => this.fetchAllComments(pageToken, appending, consecutiveErrors), 100);
                return;
            }

            // If there are more comments, and database-stored comments have not been reached, retrieve the next 100 comments
            if (response.data.nextPageToken !== undefined && proceed) {
                setTimeout(() => this.fetchAllComments(response.data.nextPageToken, appending), 0);
            }
            else {
                // Finished retrieving all comment threads.
                const elapsed = Date.now() - this._startTime;
                const cpsString = this._newCommentThreads > 800 ? ('; TRUE CPS = ' + (this._newCommentThreads / elapsed * 1000).toFixed(0)) : '';
                logger.log('info', 'Retrieved video %s; %s comments in %ds' + cpsString,
                    this._id, (this._newComments).toLocaleString(), (elapsed / 1000).toFixed(1));

                // Aug 2025: Log indexed counts to debug fetch process ending prematurely.
                if (!appending) {
                    // If over 5% of expected comments are missing, log some data
                    const diff = this._commentCount - this._indexedComments;
                    if (diff / this._commentCount > 0.05 && diff > 100) {
                        this.debugStream.write(
                            `[${printTimestamp(new Date())}] For video '${this._id}'. ------------------------------------------------\n` +
                            `  Expected commentCount:            ${this._commentCount.toLocaleString()}\n` +
                            `  Comments indexed:                 ${this._indexedComments.toLocaleString()}\n` +
                            `  Comment threads fetched:          ${this._newCommentThreads.toLocaleString()}\n` +
                            `  pageToken used on last request:   ${pageToken || 'NONE'}\n` +
                            `  nextPageToken given on last resp: ${response.data.nextPageToken ?? 'NONE'}\n` +
                            `  proceed:                          ${proceed}\n` + 
                            `  last response JSON:  ${JSON.stringify(response.data)}\n`
                        );
                        logger.log('warn', "On video %s: only %s of %s comments indexed.",
                            this._id, this._indexedComments.toLocaleString(), this._commentCount.toLocaleString());
                    }
                }

                this._app.database.markVideoComplete(this._id, this._video.snippet.title, elapsed,
                    this._newComments, this._newCommentThreads, appending);

                this._loadComplete = true; // To permit statistics retrieval later

                // Send the first batch of comments
                this.requestLoadedComments("dateOldest", 0, config.defaultPageSize, true, undefined, undefined, true);
            }
        }, (err) => {
            const error = err.response.data.error.errors[0];
            logger.log('error', "Comments execute error on %s: %d ('%s') - '%s'",
                this._id, err.code, error.reason, error.message);

            // Try the same request up to 10 consecutive times -- we really don't want to abort in a fetch process
            if (++consecutiveErrors < 10) {
                if (error.reason === "quotaExceeded") {
                    this._app.ytapi.quotaExceeded();
                    this._app.database.abortVideo(this._id);
                    this._socket.emit("quotaExceeded");
                }
                else {
                    // Retry
                    setTimeout(() => this.fetchAllComments(pageToken, appending, consecutiveErrors), 100);
                }
            }
            else {
                logger.log('warn', "Ending fetch process on %s due to %d consecutive errors.", this._id, consecutiveErrors);
                this._app.database.abortVideo(this._id);
            }
        });
    }

    fetchLinkedComment(idString, parentId, replyId, consecutiveErrors = 0) {
        this._app.ytapi.executeSingleComment(parentId).then((response) => {
            if (response.data.pageInfo.totalResults) {
                // Linked comment found
                this._linkedParent = response.data.items[0];
                const videoId = response.data.items[0].snippet.videoId;
                let getVideo = (videoId) => this._app.ytapi.executeVideo(videoId);
                if (typeof response.data.items[0].snippet.videoId === "undefined") {
                    // Comment isn't associated with a video; likely on a Discussion page
                    getVideo = () => Promise.resolve(-1);
                }
                if (replyId) {
                    // Fetch the video info & linked reply at the same time
                    Promise.all([this._app.ytapi.executeSingleReply(replyId), getVideo(videoId)]).then((responses) => {
                        const videoObject = (responses[1] === -1) ? -1 : responses[1].data.items[0];
                        this.handleNewVideo(videoObject);

                        if (responses[0].data.items[0]) {
                            // Send parent comment & linked reply
                            this.sendLinkedComment(convertComment(this._linkedParent),
                                convertComment(responses[0].data.items[0], true), videoObject);
                        }
                        else {
                            // Send only parent
                            this.sendLinkedComment(convertComment(this._linkedParent), null, videoObject);
                        }
                    }, (err) => logger.log('error', "Linked reply/video error on replyId %s, video %s: %O",
                            replyId, videoId, err.response.data.error));
                }
                else {
                    getVideo(videoId).then((res) => {
                        const videoObject = (res === -1) ? -1 : res.data.items[0];
                        this.handleNewVideo(videoObject);
                        // Send linked comment
                        this.sendLinkedComment(convertComment(response.data.items[0]), null, videoObject);
                    }, (err) => logger.log('error', "Linked video error on %s: %O", videoId, err.response.data.error));
                }
            }
            else {
                // Linked comment not found
                this.fetchTitle(idString);
            }
        }, (err) => {
            const error = err.response.data.error.errors[0];
            logger.log('error', "Linked comment execute error on %s: %d ('%s') - '%s'",
                parentId, err.code, error.reason, error.message);

            if (++consecutiveErrors < MAX_CONSECUTIVE_ERRORS) {
                if (error.reason === "quotaExceeded") {
                    this._app.ytapi.quotaExceeded();
                    this._socket.emit("quotaExceeded");
                }
                else if (error.reason === "processingFailure") {
                    setTimeout(() => this.fetchLinkedComment(idString, parentId, replyId, consecutiveErrors), 100);
                }
            }
            else {
                logger.log('warn', "Giving up fetch of Linked Comment '%s' on video %s due to %d consecutive errors.",
                    parentId, this._id, consecutiveErrors);
            }
        });
    }

    sendLinkedComment(parent, reply, video) {
        this._socket.emit("linkedComment", {parent: parent, hasReply: (reply !== null), reply: reply, videoObject: video});
    }

    requestLoadedComments(sort, commentIndex, pageSize, broadcast, minDate, maxDate, isFirstBatch = false) {
        if (!this._id) return;

        const newSet = commentIndex === 0;
        if (!minDate || minDate < 0) {
            minDate = 0;
            maxDate = 1e13;
        }

        // might make this less ugly later
        let sortBy = (sort === "likesMost" || sort === "likesLeast") ? "likeCount" : "publishedAt";
        // Including rowid ensures that any comments with identical timestamps will follow their original insertion order.
        // This works in 99.99% of cases (as long as said comments were fetched at the same time)
        sortBy += (sort === "dateOldest" || sort === "likesLeast") ? " ASC, rowid DESC" : " DESC, rowid ASC";

        try {
            const { rows, subCount, totalCount } = this._app.database.getComments(
                this._id, pageSize, commentIndex, sortBy, minDate, maxDate);

            const more = rows.length === pageSize;
            const subset = [];
            for (const commentThread of rows) {
                subset.push({
                    id: commentThread.id,
                    textDisplay: commentThread.textDisplay,
                    snippet: commentThread.snippet || undefined,
                    authorDisplayName: commentThread.authorDisplayName,
                    authorProfileImageUrl: commentThread.authorProfileImageUrl,
                    authorChannelId: commentThread.authorChannelId,
                    likeCount: commentThread.likeCount,
                    publishedAt: commentThread.publishedAt,
                    updatedAt: commentThread.updatedAt,
                    totalReplyCount: commentThread.totalReplyCount,
                    imageUrl: commentThread.imageUrl
                });
            }

            const payload = {
                reset: newSet,
                items: subset,
                showMore: more,
                subCount: subCount,
                totalCount: totalCount,
                fullStatsData: null
            };

            // If comment count is small enough, compute statistics and send them with the first batch.
            if (isFirstBatch && this._graphAvailable && this._commentCount < 100000) {
                this.getStatistics().then((fullStatsData) => {
                    payload.fullStatsData = fullStatsData;
                    this.sendLoadedComments(payload, broadcast);
                });
            }
            else {
                // Send first batch without statistics. User can manually request it later
                this.sendLoadedComments(payload, broadcast);
            }

        } catch (err) {
            logger.log('error', "Database getComments error: %O", err);
        }
    }

    sendLoadedComments(payload, broadcast) {
        if (broadcast) {
            this._io.to('video-' + this._id).emit("groupComments", payload);

            // Only the first batch is broadcasted. Clear out the socket room
            setTimeout(() => {
                this._io.of('/').in('video-' + this._id).allSockets().then(clientIds => {
                    clientIds.forEach((clientId) => this._io.sockets.sockets.get(clientId).leave('video-' + this._id));
                });
            }, 1000);
        }
        else {
            this._socket.emit("groupComments", payload);
        }
    }

    getReplies(commentId) {
        this.fetchReplies(commentId, "", []);
    }

    fetchReplies(commentId, pageToken, replies, consecutiveErrors = 0) {
        this._app.ytapi.executeReplies(commentId, pageToken).then((response) => {
            // After the May 2024 bug, make sure all replies are unique.
            const existingReplies = new Set(replies.map((reply) => reply.id));
            let hadDuplicates = false;
            response.data.items.forEach((reply) => {
                if (existingReplies.has(reply.id)) {
                    !hadDuplicates && logger.log('warn', "Duplicate reply found on comment %s: %s", commentId, reply.id);
                    hadDuplicates = true;
                }
                else {
                    replies.push(convertComment(reply, true));
                    existingReplies.add(reply.id);
                }
            });

            const shouldFetchNextPage = (
                response.data.nextPageToken &&
                response.data.nextPageToken !== pageToken &&
                !hadDuplicates &&
                // As a last resort, stop fetching past 1000 replies.
                // Comments are technically limited to 500 replies, but there have been some special cases with up to 800.
                replies.length < 1000
            );

            if (shouldFetchNextPage) {
                // Fetch next batch of replies
                setTimeout(() => this.fetchReplies(commentId, response.data.nextPageToken, replies), 0);
            }
            else {
                this.sendReplies(commentId, replies);
            }
        }, (err) => {
            const error = err.response.data.error.errors[0];
            logger.log('error', "Replies execute error on %s: %d ('%s') - '%s'",
                this._id, err.code, error.reason, error.message);

            if (++consecutiveErrors < MAX_CONSECUTIVE_ERRORS) {
                if (error.reason === "quotaExceeded") {
                    this._app.ytapi.quotaExceeded();
                    this._socket.emit("quotaExceeded");
                }
                else if (error.reason === "processingFailure") {
                    setTimeout(() => this.fetchReplies(commentId, pageToken, replies, consecutiveErrors), 100);
                }
            }
            else {
                logger.log('warn', "Giving up fetch of REPLIES on comment '%s', on video %s due to %d consecutive errors.",
                    commentId, this._id, consecutiveErrors);
            }
        });
    }

    sendReplies(commentId, items) {
        this._socket.emit("newReplies", { items: items, id: commentId});
    }

    // Computes statistics for the current video and sends them to the client.
    requestStatistics() {
        if (this._graphAvailable && this._loadComplete) {
            this.getStatistics().then((fullStatsData) => {
                this._socket.emit("statsData", fullStatsData);
                // Tell compiler to release this memory as soon as possible
                fullStatsData = undefined;
            });
        }
    }

    // Computes statistics for the current video and returns them via Promise.
    getStatistics() {
        return new Promise((resolve) => {
            const stats = this._app.database.getStatistics(this._id);
            this.makeGraphArray().then((datesArray) => {
                const fullStatsData = [stats, datesArray];
                resolve(fullStatsData);
            });
        });
    }

    // Constructs the array of all comments' dates.
    makeGraphArray() {
        // Form array of all dates
        return new Promise((resolve) => {
            const rows = this._app.database.getAllDates(this._id);
            const dates = new Array(rows.length);

            // Populate dates array in chunks of 10000 to not block the thread
            let i = 0;
            const processChunk = () => {
                let count = 0;
                while (count++ < 10000 && i < rows.length) {
                    dates[i] = rows[i].publishedAt;
                    i++;
                }
                if (i < rows.length) {
                    setTimeout(processChunk, 0);
                }
                else {
                    resolve(dates);
                }
            }
            processChunk();
        });
    }

}

module.exports = Video;